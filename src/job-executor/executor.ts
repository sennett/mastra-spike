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
// Runs: each job is executed by Mastra runs (recorded as runs, linked by currentRunId). A run that
// suspends is resumed later with the same run id. A run that ends without the job calling
// complete_job is followed by a continuation run. After a restart, recoverJobs() reconnects every
// active job to its run: an interrupted run is recovered from its last checkpoint.
import { randomUUID } from 'node:crypto';
import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { accessFor, conflicts } from './access';
import {
  ACTIVE_STATES,
  FINAL_STATES,
  type JobEvent,
  type JobId,
  type JobRecord,
  type JobState,
  type JobStore,
  type RunRecord,
  type TenantId,
  type ToolAccess,
} from './store';

export type { JobId, JobState, TenantId };

export interface JobScope {
  // What the job is for. Compared with active jobs' prompts to find overlaps.
  prompt: string;
  tenantId: TenantId;
  // How to do it (optional): given to the agent with the prompt, but not compared.
  instructions?: string;
}

// ---- Interrupts: why a job is Paused ----
// A tool that can't continue suspends its run with one of these (minus jobId); the executor adds
// the jobId, pauses the job and tells listeners.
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
// Raised by the executor itself, before a job starts, when an active job conflicts on the same
// data (at least one of them writing) and has a similar goal. Answered with resolveOverlap().
export interface OverlappingJob {
  jobId: JobId;
  prompt: string;
  state: JobState;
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

// ---- What the executor needs from the agent (a Mastra DurableAgent) ----
export interface RunHandle {
  runId: string;
  output: { finishReason: Promise<string | undefined>; text: Promise<string> };
}
export interface RunCallbacks {
  onSuspended?: (data: { suspendPayload?: unknown }) => void | Promise<void>;
  onChunk?: (chunk: { type: string }) => void | Promise<void>;
}
export interface DurableJobAgent {
  stream(messages: unknown, options: any): Promise<RunHandle>;
  resume(runId: string, resumeData: unknown, options?: any): Promise<RunHandle>;
  recover(runId: string, options?: any): Promise<RunHandle>;
  listActiveRuns(options?: any): Promise<{ runs: Array<{ runId: string }> }>;
  abortRunStream?(runId: string): unknown;
  listTools(): Promise<Record<string, unknown>> | Record<string, unknown>;
}

// What callers see: the job record, its events and its runs.
export interface JobView extends Omit<JobRecord, 'restartsWithoutToolCalls' | 'completionSummary' | 'access'> {
  events: JobEvent[];
  runs: RunRecord[];
}

export interface JobExecutorOptions {
  store: JobStore;
  agentId: string;
  overlapAgentId?: string;
  maxSteps?: number;
  // Consecutive runs that may end without a single tool call (and without completing) before the
  // job fails. Runs that do make tool calls are continued indefinitely.
  maxRestarts?: number;
  // A job held for an overlap is aborted if nobody answers within this time.
  overlapHoldMs?: number;
  // How long to wait before retrying recovery of a run another process still claims.
  recoveryRetryMs?: number;
  // What each tool reads and writes; tools not listed are treated as writers.
  toolAccess: Record<string, ToolAccess>;
}

const OVERLAP_CHECK_TIMEOUT_MS = 20_000;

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

  // Before any work starts, checks for active jobs with a similar goal on the same data. If it
  // finds any, the job comes back Paused with an 'overlap' interrupt, so the caller can ask.
  async createJob(scope: JobScope): Promise<JobId> {
    const id = `job-${randomUUID().slice(0, 8)}`;
    // Every job is run by the same agent, so its access is whatever that agent's tools declare.
    const access = accessFor(Object.keys(await this.agent().listTools()), this.toolAccess);
    await this.store.insertJob({ id, tenantId: scope.tenantId, prompt: scope.prompt, instructions: scope.instructions ?? null, state: 'Starting', access });
    await this.log(id, 'created', `Job created: ${scope.prompt}`);
    await this.finishStarting(id);
    return id;
  }

  // External pause: sets a flag; the job's next tool call suspends with a 'paused' interrupt.
  async pauseJob(id: JobId) {
    const job = await this.mustGet(id);
    if (job.state !== 'Running') return;
    await this.store.updateJob(id, { pauseRequested: true });
    await this.log(id, 'pause-requested', 'Pause requested; the job will pause at its next tool call');
  }

  // Stops a job for good. Its current run is aborted; a suspended run is simply never resumed.
  async cancelJob(id: JobId, reason = 'Cancelled by request') {
    const job = await this.mustGet(id);
    if (FINAL_STATES.includes(job.state)) throw new Error(`Job ${id} is already ${job.state}`);
    await this.store.updateJob(id, { state: 'Cancelled', completedAt: new Date().toISOString(), interrupt: null, pauseRequested: false });
    this.clearHold(id);
    if (job.currentRunId) {
      await this.store.updateRun(job.currentRunId, { status: 'cancelled', endedAt: new Date().toISOString() });
      this.aborts.get(job.currentRunId)?.abort(new Error(reason));
      try {
        this.agent().abortRunStream?.(job.currentRunId);
      } catch {
        // Best effort: the gate stops any tool call that still arrives.
      }
    }
    await this.log(id, 'cancelled', reason);
  }

  // Continues a Paused job's run. `answer` is for clarifications; for permission and pause
  // interrupts the tool re-checks its preconditions when the call runs again.
  async resumeJob(id: JobId, answer?: string) {
    const job = await this.mustGet(id);
    if (job.state !== 'Paused') throw new Error(`Job ${id} is not paused`);
    if (job.interrupt?.kind === 'overlap') {
      throw new Error(`Job ${id} is held for overlapping with another job; resolve it with resolveOverlap (abort, replace or run-both)`);
    }
    if (!job.currentRunId) throw new Error(`Job ${id} has no run to resume`);
    const runId = job.currentRunId;
    await this.store.updateJob(id, { state: 'Running', interrupt: null, pauseRequested: false });
    await this.store.updateRun(runId, { status: 'running' });
    await this.log(id, 'resumed', answer ? `Resumed with answer: ${answer}` : `Resumed after ${job.interrupt?.kind ?? 'pause'}`);

    const { options, suspended } = this.runOptions(job, runId);
    this.watch(id, runId, this.agent().resume(runId, { answer: answer ?? '' }, options), suspended);
  }

  // Answers an 'overlap' interrupt. One call, so that for 'replace' the old jobs are always
  // cancelled before the new one starts.
  async resolveOverlap(id: JobId, choice: OverlapChoice) {
    const job = await this.mustGet(id);
    const i = job.interrupt;
    if (job.state !== 'Paused' || i?.kind !== 'overlap') throw new Error(`Job ${id} is not waiting on an overlap decision`);
    const others: JobId[] = i.overlaps.map((o: OverlappingJob) => o.jobId);
    this.clearHold(id);

    if (choice === 'abort') {
      await this.cancelJob(id, `Not started: user chose to keep ${others.join(', ')} instead`);
      return { cancelled: [id], started: null };
    }
    const cancelled: JobId[] = [];
    if (choice === 'replace') {
      for (const oid of others) {
        const other = await this.store.getJob(oid);
        if (other && ACTIVE_STATES.includes(other.state)) {
          await this.cancelJob(oid, `Replaced by ${id}`);
          cancelled.push(oid);
        }
      }
    }
    await this.store.updateJob(id, { interrupt: null });
    await this.log(
      id,
      'resumed',
      choice === 'replace'
        ? `User chose to replace ${cancelled.join(', ') || 'the overlapping jobs (already finished)'} with this job`
        : `User chose to run it alongside ${others.join(', ')}`,
    );
    await this.startJob(id);
    return { cancelled, started: id };
  }

  registerInterruptListener(listener: InterruptListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async getJob(id: JobId): Promise<JobView | undefined> {
    const job = await this.store.getJob(id);
    return job && this.view(job);
  }

  async getJobs(tenantId?: TenantId): Promise<JobView[]> {
    const jobs = await this.store.listJobs(tenantId ? { tenantId } : {});
    return Promise.all(jobs.map((j) => this.view(j)));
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
  async recoverJobs() {
    const jobs = await this.store.listJobs({ states: ACTIVE_STATES });
    if (!jobs.length) return { recovered: 0 };
    const active = new Set((await this.agent().listActiveRuns()).runs.map((r) => r.runId));
    for (const job of jobs) {
      try {
        if (job.state === 'Starting') {
          await this.log(job.id, 'recovered', 'Restarted while checking for overlaps; checking again');
          await this.finishStarting(job.id);
        } else if (job.state === 'Paused') {
          if (job.interrupt?.kind === 'overlap') {
            const left = Math.max(0, this.overlapHoldMs - (Date.now() - new Date(job.updatedAt).getTime()));
            this.scheduleHold(job.id, left);
          }
        } else if (job.completionSummary) {
          await this.complete(job);
        } else if (job.currentRunId && active.has(job.currentRunId)) {
          await this.recoverRun(job, job.currentRunId);
        } else {
          await this.log(job.id, 'recovered', 'Its run was not checkpointed mid-step; continuing with a new run');
          await this.startRun(job.id, 'continue');
        }
      } catch (e: any) {
        console.error(`[jobs] ${job.id} recovery failed`, e);
      }
    }
    return { recovered: jobs.length };
  }

  // ---- Used by the job tools ----

  async recordCompletion(id: JobId, summary: string) {
    await this.store.updateJob(id, { completionSummary: summary });
    await this.log(id, 'completion-recorded', 'The agent called complete_job');
  }

  getJobRecord(id: JobId) {
    return this.store.getJob(id);
  }

  // ---- Internals ----

  private agent(): DurableJobAgent {
    if (!this.mastra) throw new Error('JobExecutor not attached to Mastra');
    return this.mastra.getAgent(this.agentId) as unknown as DurableJobAgent;
  }

  private async view(job: JobRecord): Promise<JobView> {
    const { restartsWithoutToolCalls: _r, completionSummary: _c, access: _a, ...rest } = job;
    const [events, runs] = await Promise.all([this.store.listEvents(job.id), this.store.listRuns(job.id)]);
    return { ...rest, events, runs };
  }

  private async finishStarting(id: JobId) {
    const job = await this.mustGet(id);
    const overlaps = await this.findOverlaps(job);
    if ((await this.mustGet(id)).state === 'Cancelled') return;
    if (overlaps.length) {
      const list = overlaps.map((o) => `${o.jobId} (${o.state})`).join(', ');
      await this.interrupt(id, {
        kind: 'overlap',
        jobId: id,
        reason: `A similar job is already active on the same data: ${list}. Abort this one, replace the active one, or run both?`,
        overlaps,
      });
      this.scheduleHold(id, this.overlapHoldMs);
      return;
    }
    await this.startJob(id);
  }

  private scheduleHold(id: JobId, ms: number) {
    this.clearHold(id);
    const timer = setTimeout(async () => {
      this.holdTimers.delete(id);
      const job = await this.store.getJob(id);
      if (job?.state === 'Paused' && job.interrupt?.kind === 'overlap') {
        await this.cancelJob(id, `Not started: no answer to the overlap question within ${this.overlapHoldMs / 60_000} minutes`);
      }
    }, ms);
    timer.unref?.();
    this.holdTimers.set(id, timer);
  }

  private clearHold(id: JobId) {
    const t = this.holdTimers.get(id);
    if (t) clearTimeout(t);
    this.holdTimers.delete(id);
  }

  private async startJob(id: JobId) {
    await this.store.updateJob(id, { state: 'Running' });
    await this.startRun(id, 'start');
  }

  // Starts a new Mastra run for the job. The run id is chosen here and recorded before the run
  // starts, so the job is always linked to its run, even if the process dies straight after.
  private async startRun(id: JobId, reason: 'start' | 'continue') {
    const job = await this.mustGet(id);
    const runId = randomUUID();
    await this.store.startRun({ runId, jobId: id, reason });
    const task = job.instructions ? `${job.prompt}\n\n${job.instructions}` : job.prompt;
    let message = `Job ${id}. Task: ${task}`;
    if (reason === 'continue') {
      // A new run doesn't remember what an earlier run asked; hand it the answers so it doesn't ask again.
      const answered = (await this.answeredQuestions(id)).map((qa) => `- Q: ${qa.question}\n  A: ${qa.answer}`);
      message = `Job ${id}. Continue the task where it left off. Task: ${task}`;
      if (answered.length) message += `\n\nThe user already answered these questions; follow the answers and don't ask again:\n${answered.join('\n')}`;
    }
    const { options, suspended } = this.runOptions(job, runId);
    this.watch(id, runId, this.agent().stream([{ role: 'user', content: message }], { ...options, runId }), suspended);
  }

  private async recoverRun(job: JobRecord, runId: string) {
    await this.store.incrementRun(runId, 'recoveries');
    await this.log(job.id, 'recovered', `Recovering run ${runId} from its last checkpoint`);
    const { options, suspended } = this.runOptions(job, runId);
    try {
      this.watch(job.id, runId, this.agent().recover(runId, options), suspended, true);
    } catch (e) {
      this.retryRecovery(job.id, runId, e);
    }
  }

  // A run another process still claims (its claim lapses ~15s after that process died) can't be
  // recovered yet: try again shortly.
  private retryRecovery(id: JobId, runId: string, error: unknown) {
    console.log(`[jobs] ${id} run ${runId} not recoverable yet (${String((error as any)?.message ?? error).slice(0, 120)}); retrying`);
    const timer = setTimeout(async () => {
      const job = await this.store.getJob(id);
      if (job?.state === 'Running' && job.currentRunId === runId) await this.recoverRun(job, runId);
    }, this.recoveryRetryMs);
    timer.unref?.();
  }

  private runOptions(job: JobRecord, runId: string) {
    const abort = new AbortController();
    this.aborts.set(runId, abort);
    const suspended: { payload?: unknown } = {};
    const options = {
      maxSteps: this.maxSteps,
      abortSignal: abort.signal,
      // One memory thread per job.
      memory: { thread: job.id, resource: job.tenantId },
      // Kept with the durable run, so tools still find their job after a resume or recovery.
      requestContext: new RequestContext([
        ['jobId', job.id],
        ['tenantId', job.tenantId],
      ]),
      closeOnSuspend: true,
      onSuspended: (data: { suspendPayload?: unknown }) => {
        suspended.payload = data?.suspendPayload ?? {};
      },
      onChunk: async (chunk: { type: string }) => {
        if (chunk.type === 'tool-result') await this.store.incrementRun(runId, 'toolCalls');
      },
    };
    return { options, suspended };
  }

  private watch(id: JobId, runId: string, handle: Promise<RunHandle>, suspended: { payload?: unknown }, isRecovery = false) {
    void this.drive(id, runId, handle, suspended, isRecovery).finally(() => this.aborts.delete(runId));
  }

  // Waits for the run to end, then decides what happens to the job.
  private async drive(id: JobId, runId: string, handle: Promise<RunHandle>, suspended: { payload?: unknown }, isRecovery: boolean) {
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

    const job = await this.store.getJob(id);
    // A cancelled job ignores whatever its run did; a superseded run is ignored too.
    if (!job || job.state === 'Cancelled' || job.currentRunId !== runId) return;
    if (error && isRecovery && stillClaimed(error)) return this.retryRecovery(id, runId, error);

    if (!error && (finishReason === 'suspended' || suspended.payload)) {
      await this.store.updateRun(runId, { status: 'suspended' });
      // A tool that suspended without saying why counts as a pause.
      const raw = suspended.payload as { kind?: string; reason?: string } | undefined;
      const payload = (raw?.kind ? raw : { kind: 'paused', reason: raw?.reason ?? 'Suspended' }) as Omit<Interruption, 'jobId'>;
      await this.interrupt(id, { ...payload, jobId: id } as Interruption);
      return;
    }

    await this.store.updateRun(runId, { status: error ? 'failed' : 'finished', endedAt: new Date().toISOString() });
    if (!error && job.completionSummary) return this.complete(job);

    // The run ended without completing the job (the model stopped early, or the run failed).
    // Continue with a new run; give up only after several runs in a row that did nothing.
    const run = await this.store.getRun(runId);
    const idle = run && run.toolCalls > 0 ? 0 : job.restartsWithoutToolCalls + 1;
    const why = error ? `Run failed (${String((error as any)?.message ?? error).slice(0, 160)})` : 'Run ended before the job was complete';
    if (idle > this.maxRestarts) {
      const message = error ? String((error as any)?.message ?? error) : 'The agent kept stopping without doing any work or completing the job.';
      await this.store.updateJob(id, { state: 'Failed', error: message, completedAt: new Date().toISOString(), restartsWithoutToolCalls: idle });
      await this.log(id, 'failed', message);
      return;
    }
    await this.store.updateJob(id, { restartsWithoutToolCalls: idle });
    await this.log(id, 'restarted', `${why}; continuing with a new run${idle ? ` (${idle}/${this.maxRestarts} without progress)` : ''}`);
    await this.startRun(id, 'continue');
  }

  // The clarification questions the job asked and the user's answers, from its events, in order.
  private async answeredQuestions(id: JobId) {
    const pairs: Array<{ question: string; answer: string }> = [];
    let question: string | null = null;
    for (const e of await this.store.listEvents(id)) {
      if (e.type === 'interrupt' && e.message.startsWith('clarification: ')) question = e.message.slice('clarification: '.length);
      else if (e.type === 'resumed' && e.message.startsWith('Resumed with answer: ') && question !== null) {
        pairs.push({ question, answer: e.message.slice('Resumed with answer: '.length) });
        question = null;
      }
    }
    return pairs;
  }

  // The result is the agent's summary, plus the answers the user gave along the way.
  private async complete(job: JobRecord) {
    const answers = (await this.store.listEvents(job.id))
      .filter((e) => e.type === 'resumed' && e.message.startsWith('Resumed with answer: '))
      .map((e) => `- ${e.message.slice('Resumed with answer: '.length)}`);
    const result = answers.length ? `${job.completionSummary}\n\nYour answers during the job:\n${answers.join('\n')}` : job.completionSummary;
    await this.store.updateJob(job.id, { state: 'Completed', result, completedAt: new Date().toISOString() });
    await this.log(job.id, 'completed', 'Completed');
  }

  // Two steps: a cheap structural filter (active jobs sharing a resource where at least one of
  // the two writes; read/read never conflicts), then the overlap agent compares the free-text
  // goals. If the comparison fails, err on the side of asking the user.
  private async findOverlaps(job: JobRecord): Promise<OverlappingJob[]> {
    const candidates = (await this.store.listJobs({ tenantId: job.tenantId, states: ACTIVE_STATES }))
      .filter((j) => j.id !== job.id)
      .map((j) => ({ j, shared: conflicts(job.access, j.access) }))
      .filter((c) => c.shared.length > 0);
    if (!candidates.length) {
      await this.log(job.id, 'overlap-check', 'No active job writes to data this job uses, or reads data it writes');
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

    await this.log(job.id, 'overlap-check', `Comparing goals with ${candidates.length} active job(s) that conflict on: ${[...new Set(candidates.flatMap((c) => c.shared))].join('; ')}`);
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
      await this.log(job.id, 'overlap-check', found.length ? `Overlaps with ${found.map((o) => o.jobId).join(', ')}` : 'Active jobs touch the same data but have different goals');
      return found;
    } catch (e: any) {
      const reason = `Could not compare goals automatically (${String(e?.message ?? e).slice(0, 80)}); it conflicts on the same data.`;
      await this.log(job.id, 'overlap-check', reason);
      return candidates.map((c) => toOverlap(c, reason));
    }
  }

  private async interrupt(id: JobId, interrupt: Interruption) {
    await this.store.updateJob(id, { state: 'Paused', interrupt });
    await this.log(id, 'interrupt', `${interrupt.kind}: ${interrupt.reason}`);
    for (const l of this.listeners) {
      try {
        l(interrupt);
      } catch (e) {
        console.error('[jobs] interrupt listener failed', e);
      }
    }
  }

  private async mustGet(id: JobId) {
    const job = await this.store.getJob(id);
    if (!job) throw new Error(`Unknown job ${id}`);
    return job;
  }

  private async log(id: JobId, type: string, message: string) {
    await this.store.addEvent(id, type, message);
    console.log(`[jobs] ${id} ${type}: ${message}`);
  }
}
