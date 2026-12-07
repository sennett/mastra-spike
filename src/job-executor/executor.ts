// The Job Executor. Generic: it knows nothing about what a job does. A job is a prompt run by one
// durable agent; its state lives in a JobStore (Postgres in the app), so jobs survive restarts.
//
// Lifecycle:
//   createJob -> Starting (overlap check) -> Running -> Completed | Failed | Cancelled
//                                              ^  |
//                    resumeJob / resolveOverlap  |  a tool suspends (permission, clarification,
//                                              |  v  external pause) or the job overlaps another
//                                             Paused
//
// Every state change is one JobStore.transition(): atomic (job, run and event together) and
// conditional on the state the change expects. When it returns null another change got there first
// (e.g. a cancel), and the executor backs off instead of overwriting it.
//
// Runs: each job is executed by Mastra runs (linked by currentRunId). A run that suspends is resumed
// later with the same run id. A run that ends without the job calling complete_job is followed by a
// continuation run. After a restart, recoverJobs() reconnects every active job to its run.
import { randomUUID } from 'node:crypto';
import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { tenantContextEntries } from '../auth';
import { accessFor, conflicts } from './access';
import {
  ACTIVE_STATES,
  type JobEvent,
  type JobId,
  type JobRecord,
  type JobState,
  type JobStore,
  type RunRecord,
  type TenantId,
  type ToolAccess,
  type Transition,
} from './persistence';

export type { JobId, JobState, TenantId };

export interface JobScope {
  tenantId: TenantId;
  // What the job is for. Compared with active jobs' prompts to find overlaps.
  prompt: string;
  // How to do it (optional): given to the agent with the prompt, but not compared.
  instructions?: string;
  // Callers that may retry the same request (e.g. a replayed tool call) pass a key: a repeat returns
  // the job the first call created instead of creating another.
  idempotencyKey?: string;
}

// ---- Interrupts: why a job is Paused ----
// A tool that can't continue suspends its run with one of these (minus jobId); the executor adds the
// jobId, pauses the job and tells listeners.
export interface PermissionNeeded {
  kind: 'permission';
  jobId: JobId;
  reason: string;
  tool?: string;
  connector?: string;
}
export interface ClarificationNeeded {
  kind: 'clarification';
  jobId: JobId;
  scope: string;
  reason: string;
}
// External pause (pauseJob) goes through the same path: the next tool call suspends.
export interface PauseRequested {
  kind: 'paused';
  jobId: JobId;
  reason: string;
}
// Raised by the executor itself, before a job starts, when an active job conflicts on the same data
// (at least one of them writing) and has a similar goal. Answered with resolveOverlap().
export interface OverlappingJob {
  jobId: JobId;
  prompt: string;
  state: JobState;
  conflicts: string[];
  // If the active job is waiting on a question to the user, replacing it drops that question.
  pendingQuestion: string | null;
  why: string;
}
export const OVERLAP_CHOICES = ['abort', 'replace', 'run-both'] as const;
export type OverlapChoice = (typeof OVERLAP_CHOICES)[number];
export interface OverlapDetected {
  kind: 'overlap';
  jobId: JobId;
  reason: string;
  overlaps: OverlappingJob[];
}
export type Interruption = PermissionNeeded | ClarificationNeeded | PauseRequested | OverlapDetected;
// In-process only: it won't survive the Job Executor becoming its own service (callers will poll
// the interrupt feed, or get a webhook, instead).
export type InterruptListener = (i: Interruption) => void;

// ---- What callers see ----
// A job in a list: small and serialisable.
export interface JobSummary {
  id: JobId;
  tenantId: TenantId;
  prompt: string;
  state: JobState;
  interrupt: Interruption | null;
  pauseRequested: boolean;
  currentRunId: string | null;
  result: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}
// One job in detail: its events and runs too.
export interface JobDetail extends JobSummary {
  events: Array<Omit<JobEvent, 'jobId'>>;
  runs: RunRecord[];
}

// ---- What the executor needs from the agent (a Mastra DurableAgent) ----
export interface RunHandle {
  runId: string;
  output: { finishReason: Promise<string | undefined>; text: Promise<string> };
}
export interface DurableJobAgent {
  stream(messages: unknown, options: any): Promise<RunHandle>;
  resume(runId: string, resumeData: unknown, options?: any): Promise<RunHandle>;
  recover(runId: string, options?: any): Promise<RunHandle>;
  listActiveRuns(options?: any): Promise<{ runs: Array<{ runId: string }> }>;
  abortRunStream?(runId: string): unknown;
  listTools(): Promise<Record<string, unknown>> | Record<string, unknown>;
}

export interface JobExecutorOptions {
  store: JobStore;
  agentId: string;
  overlapAgentId?: string;
  maxSteps?: number;
  // Consecutive runs that may end without a single tool call (and without completing) before the job
  // fails. Runs that do make tool calls are continued indefinitely.
  maxRestarts?: number;
  // A job held for an overlap is aborted if nobody answers within this time.
  overlapHoldMs?: number;
  // How long to wait before retrying recovery of a run another process still claims.
  recoveryRetryMs?: number;
  // What each tool reads and writes; tools not listed are treated as writers.
  toolAccess: Record<string, ToolAccess>;
}

const OVERLAP_CHECK_TIMEOUT_MS = 20_000;
const nowIso = () => new Date().toISOString();

// Recovering a run that the process which died still claims fails until the claim lapses (~15s).
// Mastra reports it with a code (DURABLE_AGENT_RUN_ACTIVE / _EXECUTION_CONFLICT) when it throws, but
// only as a message when the error comes through the run's stream.
function stillClaimed(error: unknown) {
  const e = error as { code?: string; message?: string } | undefined;
  return /RUN_ACTIVE|EXECUTION_CONFLICT/.test(e?.code ?? '') || /still being executed|claim/i.test(e?.message ?? '');
}

export class JobExecutor {
  private mastra: Mastra | null = null;
  private listeners = new Set<InterruptListener>();
  // Runs driven by this process, so cancel can stop them at once.
  private aborts = new Map<string, AbortController>();
  private holdTimers = new Map<JobId, ReturnType<typeof setTimeout>>();
  private readonly store: JobStore;
  private readonly agentId: string;
  private readonly overlapAgentId: string;
  private readonly maxSteps: number;
  private readonly maxRestarts: number;
  private readonly overlapHoldMs: number;
  private readonly recoveryRetryMs: number;
  private readonly toolAccess: Record<string, ToolAccess>;

  constructor(options: JobExecutorOptions) {
    this.store = options.store;
    this.agentId = options.agentId;
    this.overlapAgentId = options.overlapAgentId ?? 'overlapAgent';
    this.maxSteps = options.maxSteps ?? 200;
    this.maxRestarts = options.maxRestarts ?? 5;
    this.overlapHoldMs = options.overlapHoldMs ?? 10 * 60_000;
    this.recoveryRetryMs = options.recoveryRetryMs ?? 16_000;
    this.toolAccess = options.toolAccess;
  }

  attach(mastra: Mastra) {
    this.mastra = mastra;
  }

  // ---- Interface ----

  // Before any work starts, checks for active jobs with a similar goal on the same data. If it finds
  // any, the job comes back Paused with an 'overlap' interrupt, so the caller can ask. With an
  // idempotency key, a repeat returns the first job and does nothing else.
  async createJob(scope: JobScope): Promise<JobId> {
    // Every job is run by the same agent, so its access is whatever that agent's tools declare.
    const access = accessFor(Object.keys(await this.agent().listTools()), this.toolAccess);
    const { job, created } = await this.store.insertJob({
      id: `job-${randomUUID().slice(0, 8)}`,
      tenantId: scope.tenantId,
      prompt: scope.prompt,
      instructions: scope.instructions ?? null,
      idempotencyKey: scope.idempotencyKey ?? null,
      state: 'Starting',
      access,
    });
    if (!created) return job.id;
    await this.log(job, 'created', `Job created: ${scope.prompt}`);
    await this.finishStarting(job);
    return job.id;
  }

  // External pause: sets a flag; the job's next tool call suspends with a 'paused' interrupt.
  async pauseJob(tenantId: TenantId, id: JobId) {
    await this.mustGet(tenantId, id);
    await this.store.transition(tenantId, id, {
      from: ['Running'],
      patch: { pauseRequested: true },
      event: { type: 'pause-requested', message: 'Pause requested; the job will pause at its next tool call' },
    });
  }

  // Stops a job for good. Its current run is aborted; a suspended run is simply never resumed.
  async cancelJob(tenantId: TenantId, id: JobId, reason = 'Cancelled by request') {
    const job = await this.mustGet(tenantId, id);
    const cancelled = await this.store.transition(tenantId, id, {
      from: ACTIVE_STATES,
      patch: { state: 'Cancelled', completedAt: nowIso(), interrupt: null, pauseRequested: false, holdUntil: null },
      runStatus: job.currentRunId ? { runId: job.currentRunId, status: 'cancelled' } : undefined,
      event: { type: 'cancelled', message: reason },
    });
    if (!cancelled) throw new Error(`Job ${id} is already ${(await this.mustGet(tenantId, id)).state}`);
    this.clearHold(id);
    if (cancelled.currentRunId) {
      this.aborts.get(cancelled.currentRunId)?.abort(new Error(reason));
      try {
        this.agent().abortRunStream?.(cancelled.currentRunId);
      } catch {
        // Best effort: the gate stops any tool call that still arrives.
      }
    }
  }

  // Continues a Paused job's run. `answer` is for clarifications; for permission and pause interrupts
  // the tool re-checks its preconditions when the call runs again.
  async resumeJob(tenantId: TenantId, id: JobId, answer?: string) {
    const job = await this.mustGet(tenantId, id);
    if (job.state !== 'Paused') throw new Error(`Job ${id} is not paused`);
    if (job.interrupt?.kind === 'overlap') {
      throw new Error(`Job ${id} is held for overlapping with another job; resolve it with resolveOverlap (abort, replace or run-both)`);
    }
    if (!job.currentRunId) throw new Error(`Job ${id} has no run to resume`);
    // The question and its answer are stored together with the state change, as data.
    const question = job.interrupt?.kind === 'clarification' ? job.interrupt.reason : null;
    const resumed = await this.store.transition(tenantId, id, {
      from: ['Paused'],
      patch: { state: 'Running', interrupt: null, pauseRequested: false },
      runStatus: { runId: job.currentRunId, status: 'running' },
      event: {
        type: 'resumed',
        message: answer ? `Resumed with answer: ${answer}` : `Resumed after ${job.interrupt?.kind ?? 'pause'}`,
        payload: question && answer ? { question, answer } : null,
      },
    });
    // Another resume or a cancel got there first: only the winner resumes the run.
    if (!resumed) throw new Error(`Job ${id} is not paused`);
    const runId = job.currentRunId;
    this.watch(resumed, runId, this.agent().resume(runId, { answer: answer ?? '' }, this.runOptions(resumed, runId)));
  }

  // Answers an 'overlap' interrupt. For 'replace', the old jobs are cancelled before the new one starts.
  async resolveOverlap(tenantId: TenantId, id: JobId, choice: OverlapChoice) {
    const job = await this.mustGet(tenantId, id);
    const i = job.interrupt as Interruption | null;
    if (job.state !== 'Paused' || i?.kind !== 'overlap') throw new Error(`Job ${id} is not waiting on an overlap decision`);
    const others = i.overlaps.map((o) => o.jobId);

    if (choice === 'abort') {
      await this.cancelJob(tenantId, id, `Not started: user chose to keep ${others.join(', ')} instead`);
      return { cancelled: [id], started: null };
    }
    const cancelled: JobId[] = [];
    if (choice === 'replace') {
      for (const oid of others) {
        const other = await this.store.getJob(tenantId, oid);
        if (other && ACTIVE_STATES.includes(other.state)) {
          try {
            await this.cancelJob(tenantId, oid, `Replaced by ${id}`);
            cancelled.push(oid);
          } catch {
            // It finished meanwhile: nothing to replace.
          }
        }
      }
    }
    const started = await this.startRun(job, 'start', {
      from: ['Paused'],
      patch: { state: 'Running', interrupt: null, holdUntil: null },
      event: {
        type: 'resumed',
        message:
          choice === 'replace'
            ? `User chose to replace ${cancelled.join(', ') || 'the overlapping jobs (already finished)'} with this job`
            : `User chose to run it alongside ${others.join(', ')}`,
      },
    });
    if (!started) throw new Error(`Job ${id} is not waiting on an overlap decision`);
    this.clearHold(id);
    return { cancelled, started: id };
  }

  registerInterruptListener(listener: InterruptListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async getJob(tenantId: TenantId, id: JobId): Promise<JobDetail | undefined> {
    const job = await this.store.getJob(tenantId, id);
    if (!job) return undefined;
    const [events, runs] = await Promise.all([this.store.listEvents(tenantId, [id]), this.store.listRuns(tenantId, [id])]);
    return { ...summary(job), events: events.map(({ jobId: _j, ...e }) => e), runs };
  }

  // Newest first, a page at a time (pass the last job of a page as `before`).
  async listJobs(tenantId: TenantId, options: { limit?: number; before?: { createdAt: string; id: JobId }; states?: readonly JobState[] } = {}) {
    return (await this.store.listJobs(tenantId, { limit: options.limit ?? 50, before: options.before, states: options.states })).map(summary);
  }

  // Several jobs in detail, with their events and runs in two queries in all (for the jobs page).
  async getJobDetails(tenantId: TenantId, jobs: JobSummary[]): Promise<JobDetail[]> {
    const ids = jobs.map((j) => j.id);
    const [events, runs] = await Promise.all([this.store.listEvents(tenantId, ids), this.store.listRuns(tenantId, ids)]);
    return jobs.map((j) => ({
      ...j,
      events: events.filter((e) => e.jobId === j.id).map(({ jobId: _j, ...e }) => e),
      runs: runs.filter((r) => r.jobId === j.id),
    }));
  }

  async getInterruptFeed(tenantId: TenantId, limit = 20) {
    return this.store.listInterruptEvents(tenantId, limit);
  }

  // Reconnects every active job to its run after a restart. Call once at startup.
  //   Starting         -> run the overlap check again
  //   Running, its run checkpointed as running -> recover the run from its last checkpoint
  //   Running, no checkpoint (e.g. it crashed between runs) -> start a continuation run
  //   Running, complete_job already recorded -> complete it
  //   Paused           -> nothing: it waits for resumeJob (a suspended run resumes from storage)
  //   Paused (overlap) -> restart the hold timer for the time that's left
  //
  // Assumes one process runs the Job Executor: it takes no claim on the jobs it recovers, so two
  // processes would both recover every job. Before running several, add a lease (e.g. recovered_by
  // and lease_until on jobs, claimed with a conditional update).
  async recoverJobs() {
    const jobs = await this.store.listActiveJobsForRecovery();
    if (!jobs.length) return { recovered: 0 };
    const active = new Set((await this.agent().listActiveRuns()).runs.map((r) => r.runId));
    for (const job of jobs) {
      try {
        if (job.state === 'Starting') {
          await this.log(job, 'recovered', 'Restarted while checking for overlaps; checking again');
          await this.finishStarting(job);
        } else if (job.state === 'Paused') {
          if (job.interrupt?.kind === 'overlap') {
            const left = job.holdUntil ? new Date(job.holdUntil).getTime() - Date.now() : this.overlapHoldMs;
            this.scheduleHold(job, Math.max(0, left));
          }
        } else if (job.completionSummary) {
          await this.complete(job, null);
        } else if (job.currentRunId && active.has(job.currentRunId)) {
          await this.recoverRun(job, job.currentRunId);
        } else {
          await this.startRun(job, 'continue', {
            from: ['Running'],
            event: { type: 'recovered', message: 'Its run was not checkpointed mid-step; continuing with a new run' },
          });
        }
      } catch (e: any) {
        console.error(`[jobs] ${job.id} recovery failed`, e);
      }
    }
    return { recovered: jobs.length };
  }

  // ---- Used by the job tools ----

  async recordCompletion(tenantId: TenantId, id: JobId, summary: string) {
    await this.store.transition(tenantId, id, {
      from: ['Running'],
      patch: { completionSummary: summary },
      event: { type: 'completion-recorded', message: 'The agent called complete_job' },
    });
  }

  getJobRecord(tenantId: TenantId, id: JobId) {
    return this.store.getJob(tenantId, id);
  }

  // ---- Internals ----

  private agent(): DurableJobAgent {
    if (!this.mastra) throw new Error('JobExecutor not attached to Mastra');
    return this.mastra.getAgent(this.agentId) as unknown as DurableJobAgent;
  }

  private async finishStarting(job: JobRecord) {
    const overlaps = await this.findOverlaps(job);
    if (overlaps.length) {
      const list = overlaps.map((o) => `${o.jobId} (${o.state})`).join(', ');
      const interrupt: OverlapDetected = {
        kind: 'overlap',
        jobId: job.id,
        reason: `A similar job is already active on the same data: ${list}. Abort this one, replace the active one, or run both?`,
        overlaps,
      };
      const held = await this.interrupt(job, interrupt, ['Starting'], { holdUntil: new Date(Date.now() + this.overlapHoldMs).toISOString() });
      if (held) this.scheduleHold(held, this.overlapHoldMs);
      return;
    }
    // Lost the race to a cancel during the overlap check: startRun returns null and nothing starts.
    await this.startRun(job, 'start', { from: ['Starting'], patch: { state: 'Running' } });
  }

  private scheduleHold(job: JobRecord, ms: number) {
    this.clearHold(job.id);
    const timer = setTimeout(async () => {
      this.holdTimers.delete(job.id);
      const current = await this.store.getJob(job.tenantId, job.id);
      if (current?.state === 'Paused' && current.interrupt?.kind === 'overlap') {
        await this.cancelJob(job.tenantId, job.id, `Not started: no answer to the overlap question within ${this.overlapHoldMs / 60_000} minutes`).catch(
          () => {},
        );
      }
    }, ms);
    timer.unref?.();
    this.holdTimers.set(job.id, timer);
  }

  private clearHold(id: JobId) {
    const t = this.holdTimers.get(id);
    if (t) clearTimeout(t);
    this.holdTimers.delete(id);
  }

  // Starts a new Mastra run for the job, as part of a transition. The run id is chosen here and
  // recorded, atomically with the transition, before the run starts. Returns null (and starts
  // nothing) if the transition lost a race.
  private async startRun(job: JobRecord, reason: 'start' | 'continue', t: Omit<Transition, 'startRun'>) {
    const runId = randomUUID();
    const updated = await this.store.transition(job.tenantId, job.id, { ...t, startRun: { runId, reason } });
    if (!updated) return null;

    const task = updated.instructions ? `${updated.prompt}\n\n${updated.instructions}` : updated.prompt;
    let message = `Job ${job.id}. Task: ${task}`;
    if (reason === 'continue') {
      // A new run doesn't remember what an earlier run asked; hand it the answers so it doesn't ask again.
      const answered = (await this.answeredQuestions(updated)).map((qa) => `- Q: ${qa.question}\n  A: ${qa.answer}`);
      message = `Job ${job.id}. Continue the task where it left off. Task: ${task}`;
      if (answered.length) message += `\n\nThe user already answered these questions; follow the answers and don't ask again:\n${answered.join('\n')}`;
    }
    this.watch(updated, runId, this.agent().stream([{ role: 'user', content: message }], { ...this.runOptions(updated, runId), runId }));
    return updated;
  }

  private async recoverRun(job: JobRecord, runId: string) {
    await this.store.incrementRun(job.tenantId, runId, 'recoveries');
    await this.log(job, 'recovered', `Recovering run ${runId} from its last checkpoint`);
    this.watch(job, runId, this.agent().recover(runId, this.runOptions(job, runId)), true);
  }

  // A run another process still claims (its claim lapses ~15s after that process died) can't be
  // recovered yet: try again shortly.
  private retryRecovery(job: JobRecord, runId: string, error: unknown) {
    console.log(`[jobs] ${job.id} run ${runId} not recoverable yet (${String((error as any)?.message ?? error).slice(0, 120)}); retrying`);
    const timer = setTimeout(async () => {
      const current = await this.store.getJob(job.tenantId, job.id);
      if (current?.state === 'Running' && current.currentRunId === runId) await this.recoverRun(current, runId);
    }, this.recoveryRetryMs);
    timer.unref?.();
  }

  private runOptions(job: JobRecord, runId: string) {
    const abort = new AbortController();
    this.aborts.set(runId, abort);
    return {
      maxSteps: this.maxSteps,
      abortSignal: abort.signal,
      // One memory thread per job.
      memory: { thread: job.id, resource: job.tenantId },
      // Kept with the durable run, so tools still find their job after a resume or recovery.
      requestContext: new RequestContext([
        ['jobId', job.id],
        ...tenantContextEntries(job.tenantId),
      ]),
      closeOnSuspend: true,
      onSuspended: (data: { suspendPayload?: unknown }) => {
        this.suspendPayloads.set(runId, data?.suspendPayload ?? {});
      },
      onChunk: async (chunk: { type: string }) => {
        if (chunk.type === 'tool-result') await this.store.incrementRun(job.tenantId, runId, 'toolCalls');
      },
    };
  }
  private suspendPayloads = new Map<string, unknown>();

  private watch(job: JobRecord, runId: string, handle: Promise<RunHandle>, isRecovery = false) {
    void this.drive(job, runId, handle, isRecovery)
      .catch((e) => console.error(`[jobs] ${job.id} driving run ${runId} failed`, e))
      .finally(() => {
        this.aborts.delete(runId);
        this.suspendPayloads.delete(runId);
      });
  }

  // Waits for the run to end, then decides what happens to the job. Every outcome is a transition
  // from Running on this run: if the job was cancelled (or moved on) meanwhile, it does nothing.
  private async drive(job: JobRecord, runId: string, handle: Promise<RunHandle>, isRecovery: boolean) {
    let finishReason: string | undefined;
    let error: unknown;
    try {
      const h = await handle;
      // Wait for both, so a failed run's rejected text promise is never left unhandled.
      const [reason, text] = await Promise.allSettled([h.output.finishReason, h.output.text]);
      if (reason.status === 'rejected') throw reason.reason;
      if (text.status === 'rejected') throw text.reason;
      finishReason = reason.value;
    } catch (e) {
      error = e;
    }

    const current = await this.store.getJob(job.tenantId, job.id);
    if (!current || current.state !== 'Running' || current.currentRunId !== runId) return;
    if (error && isRecovery && stillClaimed(error)) return this.retryRecovery(current, runId, error);

    const payload = this.suspendPayloads.get(runId);
    if (!error && (finishReason === 'suspended' || payload !== undefined)) {
      // A tool that suspended without saying why counts as a pause.
      const raw = payload as { kind?: string; reason?: string } | undefined;
      const interrupt = { ...(raw?.kind ? raw : { kind: 'paused', reason: raw?.reason ?? 'Suspended' }), jobId: job.id } as Interruption;
      await this.interrupt(current, interrupt, ['Running'], {}, { runId, status: 'suspended' });
      return;
    }

    const runStatus = { runId, status: error ? ('failed' as const) : ('finished' as const) };
    if (!error && current.completionSummary) return void (await this.complete(current, runStatus));

    // The run ended without completing the job (the model stopped early, or the run failed). Continue
    // with a new run; give up only after several runs in a row that did nothing.
    const run = await this.store.getRun(job.tenantId, runId);
    const idle = run && run.toolCalls > 0 ? 0 : current.restartsWithoutToolCalls + 1;
    const why = error ? `Run failed (${String((error as any)?.message ?? error).slice(0, 160)})` : 'Run ended before the job was complete';
    if (idle > this.maxRestarts) {
      const message = error ? String((error as any)?.message ?? error) : 'The agent kept stopping without doing any work or completing the job.';
      await this.store.transition(job.tenantId, job.id, {
        from: ['Running'],
        patch: { state: 'Failed', error: message, completedAt: nowIso(), restartsWithoutToolCalls: idle },
        runStatus,
        event: { type: 'failed', message },
      });
      return;
    }
    await this.startRun(current, 'continue', {
      from: ['Running'],
      patch: { restartsWithoutToolCalls: idle },
      runStatus,
      event: { type: 'restarted', message: `${why}; continuing with a new run${idle ? ` (${idle}/${this.maxRestarts} without progress)` : ''}` },
    });
  }

  // The result is the agent's summary, plus the answers the user gave along the way.
  private async complete(job: JobRecord, runStatus: Transition['runStatus'] | null) {
    const answers = (await this.answeredQuestions(job)).map((qa) => `- ${qa.answer}`);
    const result = answers.length ? `${job.completionSummary}\n\nYour answers during the job:\n${answers.join('\n')}` : job.completionSummary;
    await this.store.transition(job.tenantId, job.id, {
      from: ['Running'],
      patch: { state: 'Completed', result, completedAt: nowIso() },
      runStatus: runStatus ?? undefined,
      event: { type: 'completed', message: 'Completed' },
    });
  }

  // The questions the job asked and the user's answers, in order: stored as data on 'resumed' events.
  private async answeredQuestions(job: JobRecord): Promise<Array<{ question: string; answer: string }>> {
    return (await this.store.listEvents(job.tenantId, [job.id]))
      .filter((e) => e.type === 'resumed' && e.payload?.question && e.payload?.answer)
      .map((e) => ({ question: e.payload.question, answer: e.payload.answer }));
  }

  // Two steps: a cheap structural filter (active jobs sharing a resource where at least one of the two
  // writes; read/read never conflicts), then the overlap agent compares the free-text goals. If the
  // comparison fails, err on the side of asking the user.
  private async findOverlaps(job: JobRecord): Promise<OverlappingJob[]> {
    const candidates = (await this.store.listJobs(job.tenantId, { states: ACTIVE_STATES }))
      .filter((j) => j.id !== job.id)
      .map((j) => ({ j, shared: conflicts(job.access, j.access) }))
      .filter((c) => c.shared.length > 0);
    if (!candidates.length) {
      await this.log(job, 'overlap-check', 'No active job writes to data this job uses, or reads data it writes');
      return [];
    }

    const toOverlap = (c: (typeof candidates)[number], why: string): OverlappingJob => ({
      jobId: c.j.id,
      prompt: c.j.prompt,
      state: c.j.state,
      conflicts: c.shared,
      pendingQuestion: c.j.interrupt?.kind === 'clarification' ? `${c.j.interrupt.scope}: ${c.j.interrupt.reason}` : null,
      why,
    });

    await this.log(job, 'overlap-check', `Comparing goals with ${candidates.length} active job(s) that conflict on: ${[...new Set(candidates.flatMap((c) => c.shared))].join('; ')}`);
    const message = [
      `New job goal: ${JSON.stringify(job.prompt)}`,
      'Active jobs:',
      ...candidates.map((c) => `- ${c.j.id} (${c.j.state}), conflicts on [${c.shared.join('; ')}]: ${JSON.stringify(c.j.prompt)}`),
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
      await this.log(job, 'overlap-check', found.length ? `Overlaps with ${found.map((o) => o.jobId).join(', ')}` : 'Active jobs touch the same data but have different goals');
      return found;
    } catch (e: any) {
      const reason = `Could not compare goals automatically (${String(e?.message ?? e).slice(0, 80)}); it conflicts on the same data.`;
      await this.log(job, 'overlap-check', reason);
      return candidates.map((c) => toOverlap(c, reason));
    }
  }

  // Pauses the job with the interrupt (one transition) and tells listeners. Returns null, and tells
  // nobody, if the job wasn't in an expected state any more.
  private async interrupt(
    job: JobRecord,
    interrupt: Interruption,
    from: readonly JobState[],
    extra: Transition['patch'] = {},
    runStatus?: Transition['runStatus'],
  ) {
    const paused = await this.store.transition(job.tenantId, job.id, {
      from,
      patch: { state: 'Paused', interrupt, ...extra },
      runStatus,
      event: { type: 'interrupt', message: `${interrupt.kind}: ${interrupt.reason}`, payload: { interrupt } },
    });
    if (!paused) return null;
    for (const l of this.listeners) {
      try {
        l(interrupt);
      } catch (e) {
        console.error('[jobs] interrupt listener failed', e);
      }
    }
    return paused;
  }

  private async mustGet(tenantId: TenantId, id: JobId) {
    const job = await this.store.getJob(tenantId, id);
    if (!job) throw new Error(`Unknown job ${id}`);
    return job;
  }

  private async log(job: JobRecord, type: string, message: string) {
    await this.store.addEvent(job.tenantId, job.id, type, message);
    console.log(`[jobs] ${job.id} ${type}: ${message}`);
  }
}

function summary(job: JobRecord): JobSummary {
  return {
    id: job.id,
    tenantId: job.tenantId,
    prompt: job.prompt,
    state: job.state,
    interrupt: job.interrupt as Interruption | null,
    pauseRequested: job.pauseRequested,
    currentRunId: job.currentRunId,
    result: job.result,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
  };
}
