// Jobs Executor service, following the interface in aipa/messages-poc/README.md.
// Each job is one long-running run of the `jobAgent`. Interrupts (missing connector permission,
// clarification needed, external pause) are tool suspensions: the run stops with
// finishReason 'suspended', the job becomes Paused, and listeners are notified.
// resumeJob() continues the same run with agent.resumeGenerate().

import { randomUUID } from 'node:crypto';
import type { Mastra } from '@mastra/core/mastra';
import type { ConnectorName } from './connectors';

export type TenantId = string;
export type JobId = string;

export interface JobScope {
  prompt: string;
  tenantId: TenantId;
}

export interface PermissionNeeded {
  kind: 'permission';
  jobId: JobId;
  tool: string;
  connector: ConnectorName;
  reason: string;
}
export interface ClarificationNeeded {
  kind: 'clarification';
  jobId: JobId;
  scope: string;
  reason: string;
}
// External pause (pauseJob) goes through the same interrupt path.
export interface PauseRequested {
  kind: 'paused';
  jobId: JobId;
  reason: string;
}
export type Interruption = PermissionNeeded | ClarificationNeeded | PauseRequested;
export type InterruptListener = (i: Interruption) => void;

// What a suspending tool passes to suspend(); the executor adds the jobId.
export type InterruptPayload =
  | Omit<PermissionNeeded, 'jobId'>
  | Omit<ClarificationNeeded, 'jobId'>
  | Omit<PauseRequested, 'jobId'>;

export type JobState = 'Running' | 'Paused' | 'Completed' | 'Failed' | 'Cancelled';

export interface JobEvent {
  at: string;
  type: 'created' | 'progress' | 'interrupt' | 'resumed' | 'pause-requested' | 'restarted' | 'completed' | 'failed' | 'cancelled';
  message: string;
}

export interface Job {
  id: JobId;
  prompt: string;
  tenantId: TenantId;
  state: JobState;
  progress: number; // 0..1
  processed: number;
  total: number;
  createdAt: string;
  completedAt: string | null;
  interrupt: Interruption | null;
  result: string | null;
  error: string | null;
  events: JobEvent[];
  // internal
  runId: string | null;
  pauseRequested: boolean;
  processedIds: string[];
  restarts: number;
  // set by next_email when there is nothing left to process
  queueDrained: boolean;
  processedAtLastRestart: number;
  // aborts the current agent run (used by cancelJob)
  abort: AbortController | null;
}

const JOB_AGENT_ID = 'jobAgent';
const MAX_STEPS = 200;
const MAX_RESTARTS = 5;

class JobExecutor {
  private mastra: Mastra | null = null;
  private jobs = new Map<JobId, Job>();
  private listeners = new Set<InterruptListener>();

  attach(mastra: Mastra) {
    this.mastra = mastra;
  }

  // ---- README interface ----

  createJob(scope: JobScope, total: number): JobId {
    const id = `job-${randomUUID().slice(0, 8)}`;
    const job: Job = {
      id,
      prompt: scope.prompt,
      tenantId: scope.tenantId,
      state: 'Running',
      progress: 0,
      processed: 0,
      total,
      createdAt: new Date().toISOString(),
      completedAt: null,
      interrupt: null,
      result: null,
      error: null,
      events: [],
      runId: null,
      pauseRequested: false,
      processedIds: [],
      restarts: 0,
      queueDrained: false,
      processedAtLastRestart: 0,
      abort: null,
    };
    this.jobs.set(id, job);
    this.log(job, 'created', `Job created: ${scope.prompt}`);

    this.startRun(job, `Job ${id}. Task: ${scope.prompt}`);
    return id;
  }

  // External pause: sets a flag; the next connector tool call suspends with a 'paused' interrupt.
  pauseJob(id: JobId) {
    const job = this.mustGet(id);
    if (job.state !== 'Running') return;
    job.pauseRequested = true;
    this.log(job, 'pause-requested', 'Pause requested; the job will pause at its next tool call');
  }

  // Stops a job for good. A running job's agent run is aborted immediately; a paused job is
  // simply marked Cancelled (its suspended run is never resumed).
  cancelJob(id: JobId, reason = 'Cancelled by request') {
    const job = this.mustGet(id);
    if (job.state === 'Completed' || job.state === 'Failed' || job.state === 'Cancelled') {
      throw new Error(`Job ${id} is already ${job.state}`);
    }
    job.state = 'Cancelled';
    job.completedAt = new Date().toISOString();
    job.interrupt = null;
    job.pauseRequested = false;
    job.abort?.abort(new Error(reason));
    job.abort = null;
    this.log(job, 'cancelled', reason);
  }

  // Continues a Paused job. `answer` is used for clarifications; for permission and pause
  // interrupts the tool re-checks its preconditions when resumed.
  resumeJob(id: JobId, answer?: string) {
    const job = this.mustGet(id);
    if (job.state !== 'Paused' || !job.runId) throw new Error(`Job ${id} is not paused`);
    const was = job.interrupt;
    job.state = 'Running';
    job.interrupt = null;
    job.pauseRequested = false;
    this.log(job, 'resumed', answer ? `Resumed with answer: ${answer}` : `Resumed after ${was?.kind ?? 'pause'}`);

    const run = this.agent().resumeGenerate({ answer: answer ?? '' }, { runId: job.runId, ...this.runOptions(job) });
    void this.drive(job, run);
  }

  registerInterruptListener(listener: InterruptListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getJobs(tenantId?: TenantId): Job[] {
    return [...this.jobs.values()]
      .filter((j) => !tenantId || j.tenantId === tenantId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  // ---- used by job tools ----

  getJob(id: JobId) {
    return this.jobs.get(id);
  }

  recordProcessed(job: Job, emailId: string, message: string) {
    if (!job.processedIds.includes(emailId)) job.processedIds.push(emailId);
    job.processed = job.processedIds.length;
    job.progress = job.total ? Math.min(1, job.processed / job.total) : 0;
    this.log(job, 'progress', message);
  }

  // ---- internals ----

  private agent() {
    if (!this.mastra) throw new Error('JobExecutor not attached to Mastra');
    return this.mastra.getAgent(JOB_AGENT_ID);
  }

  // Restarts are only limited when they make no progress: a model that stops early but keeps
  // processing emails can be continued indefinitely.
  private canRestart(job: Job) {
    if (job.processed > job.processedAtLastRestart) job.restarts = 0;
    job.processedAtLastRestart = job.processed;
    return job.restarts < MAX_RESTARTS;
  }

  private startRun(job: Job, message: string) {
    const run = this.agent().generate([{ role: 'user', content: message }], this.runOptions(job));
    void this.drive(job, run);
  }

  private runOptions(job: Job) {
    // A fresh controller per run, so cancelJob can stop whichever run is current.
    job.abort = new AbortController();
    return {
      maxSteps: MAX_STEPS,
      abortSignal: job.abort.signal,
      // One thread per job; tools find their job from the threadId.
      memory: { thread: job.id, resource: job.tenantId },
    };
  }

  private async drive(job: Job, run: Promise<any>) {
    try {
      const out = await run;
      // A cancelled job ignores whatever its aborted run returns: no restart, no completion.
      if (job.state === 'Cancelled') return;
      if (out.runId) job.runId = out.runId;

      if (out.finishReason === 'suspended') {
        const payload = out.suspendPayload?.suspendPayload as InterruptPayload | undefined;
        const interrupt = { ...(payload ?? { kind: 'paused', reason: 'Suspended' }), jobId: job.id } as Interruption;
        job.state = 'Paused';
        job.interrupt = interrupt;
        this.log(job, 'interrupt', `${interrupt.kind}: ${interrupt.reason}`);
        for (const l of this.listeners) {
          try {
            l(interrupt);
          } catch (e) {
            console.error('[jobs] interrupt listener failed', e);
          }
        }
        return;
      }

      // The executor, not the model, decides when the job is done: if the run ended before the
      // work queue was drained (the model stopped early), continue with a fresh run.
      if (!job.queueDrained) {
        if (this.canRestart(job)) {
          job.restarts++;
          this.log(job, 'restarted', `Run ended before the inbox was finished; continuing (${job.restarts}/${MAX_RESTARTS})`);
          this.startRun(job, `Job ${job.id}. Continue the task where it left off. Task: ${job.prompt}`);
          return;
        }
        job.state = 'Failed';
        job.error = 'The agent kept stopping before the inbox was finished.';
        this.log(job, 'failed', job.error);
        return;
      }

      job.state = 'Completed';
      job.completedAt = new Date().toISOString();
      job.result = out.text || null;
      if (job.total) job.progress = Math.max(job.progress, job.processed / job.total);
      this.log(job, 'completed', `Completed (finish reason: ${out.finishReason})`);
    } catch (e: any) {
      if (job.state === 'Cancelled') return;
      const message = e?.message ?? String(e);
      // Progress lives in the job record and the tools work off a queue, so a failed run
      // (e.g. a malformed tool call from the model) can safely restart as a fresh run.
      if (this.canRestart(job)) {
        job.restarts++;
        this.log(job, 'restarted', `Run failed (${message.slice(0, 160)}); restarting (${job.restarts}/${MAX_RESTARTS})`);
        this.startRun(job, `Job ${job.id}. Continue the task where it left off. Task: ${job.prompt}`);
        return;
      }
      job.state = 'Failed';
      job.error = message;
      this.log(job, 'failed', message);
    }
  }

  private mustGet(id: JobId) {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Unknown job ${id}`);
    return job;
  }

  private log(job: Job, type: JobEvent['type'], message: string) {
    job.events.push({ at: new Date().toISOString(), type, message });
    console.log(`[jobs] ${job.id} ${type}: ${message}`);
  }
}

// Single in-process instance shared by the chat agent's create_job tool, the job tools and the HTTP routes.
export const jobExecutor = new JobExecutor();

// Strip internal fields for API responses.
export function publicJob(job: Job) {
  const { runId: _r, pauseRequested, processedIds: _p, ...rest } = job;
  return { ...rest, pauseRequested };
}
