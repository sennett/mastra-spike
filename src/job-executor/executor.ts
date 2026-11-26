// Jobs Executor service, following the interface in aipa/messages-poc/README.md.
// Each job is one long-running run of the job agent (today `inboxTriageAgent`). Interrupts (missing connector permission,
// clarification needed, external pause) are tool suspensions: the run stops with
// finishReason 'suspended', the job becomes Paused, and listeners are notified.
// resumeJob() continues the same run with agent.resumeGenerate().

import { randomUUID } from 'node:crypto';
import type { Mastra } from '@mastra/core/mastra';
import type { ConnectorName } from './connectors';
import { accessFor, conflicts, TOOL_ACCESS, type ToolAccess } from './access';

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
// Raised by the executor itself, before the job starts any work, when an active job touches the
// same data (at least one of them writing) and has a similar goal. Resolved with resolveOverlap().
export interface OverlappingJob {
  jobId: JobId;
  prompt: string;
  state: JobState;
  processed: number;
  total: number;
  // Resources the two jobs conflict on, e.g. "gmail:inbox (both write)".
  conflicts: string[];
  // If the active job is waiting on a question to the user, replacing it drops that question.
  pendingQuestion: string | null;
  why: string;
}
export type OverlapChoice = 'abort' | 'replace' | 'run-both';
export interface OverlapDetected {
  kind: 'overlap';
  jobId: JobId;
  reason: string;
  overlaps: OverlappingJob[];
}
export type Interruption = PermissionNeeded | ClarificationNeeded | PauseRequested | OverlapDetected;
export type InterruptListener = (i: Interruption) => void;

// What a suspending tool passes to suspend(); the executor adds the jobId.
export type InterruptPayload =
  | Omit<PermissionNeeded, 'jobId'>
  | Omit<ClarificationNeeded, 'jobId'>
  | Omit<PauseRequested, 'jobId'>;

// Starting: the executor is checking for overlapping jobs; no agent run yet.
export type JobState = 'Starting' | 'Running' | 'Paused' | 'Completed' | 'Failed' | 'Cancelled';
const ACTIVE_STATES: JobState[] = ['Starting', 'Running', 'Paused'];

export interface JobEvent {
  at: string;
  type: 'created' | 'overlap-check' | 'progress' | 'interrupt' | 'resumed' | 'pause-requested' | 'restarted' | 'completed' | 'failed' | 'cancelled';
  message: string;
}

export interface Job {
  id: JobId;
  prompt: string;
  tenantId: TenantId;
  // Resources this job's tools read and write; used to find conflicting jobs.
  access: ToolAccess;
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

const OVERLAP_CHECK_TIMEOUT_MS = 20_000;

export interface JobExecutorOptions {
  // The agent that runs every job. Its tools decide what data a job reads and writes.
  agentId: string;
  // The agent that compares a new job's goal with active jobs' goals.
  overlapAgentId?: string;
  maxSteps?: number;
  // Consecutive restarts allowed without progress before a job fails.
  maxRestarts?: number;
  // A job held for an overlap is aborted if nobody answers within this time.
  overlapHoldMs?: number;
  // What each tool reads and writes; tools not listed are treated as writers.
  toolAccess?: Record<string, ToolAccess>;
}

export class JobExecutor {
  private mastra: Mastra | null = null;
  private jobs = new Map<JobId, Job>();
  private listeners = new Set<InterruptListener>();
  private readonly agentId: string;
  private readonly overlapAgentId: string;
  private readonly maxSteps: number;
  private readonly maxRestarts: number;
  private readonly overlapHoldMs: number;
  private readonly toolAccess: Record<string, ToolAccess>;

  constructor(options: JobExecutorOptions) {
    this.agentId = options.agentId;
    this.overlapAgentId = options.overlapAgentId ?? 'overlapAgent';
    this.maxSteps = options.maxSteps ?? 200;
    this.maxRestarts = options.maxRestarts ?? 5;
    this.overlapHoldMs = options.overlapHoldMs ?? 10 * 60_000;
    this.toolAccess = options.toolAccess ?? TOOL_ACCESS;
  }

  attach(mastra: Mastra) {
    this.mastra = mastra;
  }

  // ---- README interface ----

  // Async because, before any work starts, the executor checks for active jobs that touch the
  // same data (at least one of them writing) with a similar goal. If it finds any, the new job comes back Paused with an
  // 'overlap' interrupt, so the caller can ask the user straight away.
  async createJob(scope: JobScope, total: number): Promise<JobId> {
    const id = `job-${randomUUID().slice(0, 8)}`;
    // Every job is run by the same agent, so its access is whatever that agent's tools declare.
    const access = accessFor(Object.keys(await this.agent().listTools()), this.toolAccess);
    const job: Job = {
      id,
      prompt: scope.prompt,
      tenantId: scope.tenantId,
      access,
      state: 'Starting',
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

    const overlaps = await this.findOverlaps(job);
    if (job.state === 'Cancelled') return id;
    if (overlaps.length) {
      const list = overlaps.map((o) => `${o.jobId} (${o.state}, ${o.processed}/${o.total})`).join(', ');
      this.interruptJob(job, {
        kind: 'overlap',
        jobId: id,
        reason: `A similar job is already active on the same data: ${list}. Abort this one, replace the active one, or run both?`,
        overlaps,
      });
      // Don't hold a job forever if nobody answers.
      setTimeout(() => {
        if (job.state === 'Paused' && job.interrupt?.kind === 'overlap') {
          this.cancelJob(id, `Not started: no answer to the overlap question within ${this.overlapHoldMs / 60_000} minutes`);
        }
      }, this.overlapHoldMs).unref?.();
      return id;
    }
    this.startJob(job);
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
    if (job.state !== 'Paused') throw new Error(`Job ${id} is not paused`);
    const was = job.interrupt;
    if (was?.kind === 'overlap') {
      throw new Error(`Job ${id} is held for overlapping with another job; resolve it with resolveOverlap (abort, replace or run-both)`);
    }
    if (!job.runId) throw new Error(`Job ${id} has no run to resume`);
    job.state = 'Running';
    job.interrupt = null;
    job.pauseRequested = false;
    this.log(job, 'resumed', answer ? `Resumed with answer: ${answer}` : `Resumed after ${was?.kind ?? 'pause'}`);

    const run = this.agent().resumeGenerate({ answer: answer ?? '' }, { runId: job.runId, ...this.runOptions(job) });
    void this.drive(job, run);
  }

  // Answers an 'overlap' interrupt. Done in one call so that, for replace, the old jobs are
  // always cancelled before the new one starts.
  //   abort    - cancel the new job; the active jobs carry on
  //   replace  - cancel every overlapping job that is still active, then start the new one
  //   run-both - start the new one alongside them
  resolveOverlap(id: JobId, choice: OverlapChoice) {
    const job = this.mustGet(id);
    const i = job.interrupt;
    if (job.state !== 'Paused' || i?.kind !== 'overlap') throw new Error(`Job ${id} is not waiting on an overlap decision`);
    const others = i.overlaps.map((o) => o.jobId);

    if (choice === 'abort') {
      this.cancelJob(id, `Not started: user chose to keep ${others.join(', ')} instead`);
      return { cancelled: [id], started: null };
    }

    const cancelled: JobId[] = [];
    if (choice === 'replace') {
      for (const oid of others) {
        const other = this.jobs.get(oid);
        if (other && ACTIVE_STATES.includes(other.state)) {
          this.cancelJob(oid, `Replaced by ${id}`);
          cancelled.push(oid);
        }
      }
    }
    job.interrupt = null;
    this.log(
      job,
      'resumed',
      choice === 'replace'
        ? `User chose to replace ${cancelled.join(', ') || 'the overlapping jobs (already finished)'} with this job`
        : `User chose to run it alongside ${others.join(', ')}`,
    );
    this.startJob(job);
    return { cancelled, started: id };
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
    return this.mastra.getAgent(this.agentId);
  }

  // Restarts are only limited when they make no progress: a model that stops early but keeps
  // processing emails can be continued indefinitely.
  private canRestart(job: Job) {
    if (job.processed > job.processedAtLastRestart) job.restarts = 0;
    job.processedAtLastRestart = job.processed;
    return job.restarts < this.maxRestarts;
  }

  private startJob(job: Job) {
    job.state = 'Running';
    this.startRun(job, `Job ${job.id}. Task: ${job.prompt}`);
  }

  // Two steps: a cheap structural filter (active jobs sharing a resource where at least one of
  // the two writes; read/read never conflicts), then the overlap agent compares the free-text
  // goals. If the comparison fails, err on the side of asking the user.
  private async findOverlaps(job: Job): Promise<OverlappingJob[]> {
    const candidates = this.getJobs(job.tenantId)
      .filter((j) => j.id !== job.id && ACTIVE_STATES.includes(j.state))
      .map((j) => ({ j, shared: conflicts(job.access, j.access) }))
      .filter((c) => c.shared.length > 0);
    if (!candidates.length) {
      this.log(job, 'overlap-check', 'No active job writes to data this job uses, or reads data it writes');
      return [];
    }

    const toOverlap = (c: (typeof candidates)[number], why: string): OverlappingJob => ({
      jobId: c.j.id,
      prompt: c.j.prompt,
      state: c.j.state,
      processed: c.j.processed,
      total: c.j.total,
      conflicts: c.shared,
      pendingQuestion: c.j.interrupt?.kind === 'clarification' ? `${c.j.interrupt.scope}: ${c.j.interrupt.reason}` : null,
      why,
    });

    this.log(job, 'overlap-check', `Comparing goals with ${candidates.length} active job(s) that conflict on: ${[...new Set(candidates.flatMap((c) => c.shared))].join('; ')}`);
    const message = [
      `New job goal: ${JSON.stringify(job.prompt)}`,
      'Active jobs:',
      ...candidates.map((c) => `- ${c.j.id} (${c.j.state}, ${c.j.processed}/${c.j.total} done), conflicts on [${c.shared.join('; ')}]: ${JSON.stringify(c.j.prompt)}`),
    ].join('\n');

    try {
      const out = await this.mastra!.getAgent(this.overlapAgentId).generate([{ role: 'user', content: message }], {
        abortSignal: AbortSignal.timeout(OVERLAP_CHECK_TIMEOUT_MS),
      });
      console.log(`[jobs] ${job.id} overlap agent replied: ${out.text}`);
      const json = out.text.slice(out.text.indexOf('{'), out.text.lastIndexOf('}') + 1);
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed.overlaps)) throw new Error('reply had no overlaps list');
      const verdicts: Array<{ jobId: string; why?: string }> = parsed.overlaps;
      const found = candidates.flatMap((c) => {
        const v = verdicts.find((v) => v.jobId === c.j.id);
        return v ? [toOverlap(c, v.why ?? 'Similar goal on the same data.')] : [];
      });
      this.log(job, 'overlap-check', found.length ? `Overlaps with ${found.map((o) => o.jobId).join(', ')}` : 'Active jobs touch the same data but have different goals');
      return found;
    } catch (e: any) {
      const reason = `Could not compare goals automatically (${String(e?.message ?? e).slice(0, 80)}); it conflicts on the same data.`;
      this.log(job, 'overlap-check', reason);
      return candidates.map((c) => toOverlap(c, reason));
    }
  }

  private interruptJob(job: Job, interrupt: Interruption) {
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
  }

  private startRun(job: Job, message: string) {
    const run = this.agent().generate([{ role: 'user', content: message }], this.runOptions(job));
    void this.drive(job, run);
  }

  private runOptions(job: Job) {
    // A fresh controller per run, so cancelJob can stop whichever run is current.
    job.abort = new AbortController();
    return {
      maxSteps: this.maxSteps,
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
        this.interruptJob(job, { ...(payload ?? { kind: 'paused', reason: 'Suspended' }), jobId: job.id } as Interruption);
        return;
      }

      // The executor, not the model, decides when the job is done: if the run ended before the
      // work queue was drained (the model stopped early), continue with a fresh run.
      if (!job.queueDrained) {
        if (this.canRestart(job)) {
          job.restarts++;
          this.log(job, 'restarted', `Run ended before the inbox was finished; continuing (${job.restarts}/${this.maxRestarts})`);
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
        this.log(job, 'restarted', `Run failed (${message.slice(0, 160)}); restarting (${job.restarts}/${this.maxRestarts})`);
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
export const jobExecutor = new JobExecutor({ agentId: 'inboxTriageAgent' });

// Strip internal fields for API responses.
export function publicJob(job: Job) {
  const { runId: _r, pauseRequested, processedIds: _p, abort: _a, ...rest } = job;
  return { ...rest, pauseRequested };
}
