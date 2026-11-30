// Where jobs, their runs and their events are kept. One interface, two implementations: Postgres for
// the app (jobs survive restarts), in memory for unit tests. Both are held to the same contract
// (store.contract.ts).
//
// Every method is scoped to a tenant, except listActiveJobsForRecovery(), the one deliberate
// cross-tenant query (startup recovery).
//
// State changes go through transition(): one atomic, conditional write of the job, its run(s) and an
// event. It only applies if the job is still in one of the expected states, and returns null if not,
// so concurrent changes (a cancel racing a run ending, two resumes) can't overwrite each other.
import type { ToolAccess } from '../connectors';
import type { JobExecutorDb } from './db';

export type { ToolAccess };
export type JobId = string;
export type TenantId = string;

// The SQL CHECK constraints in db/migrations are copies of these, kept as a second guard.
export const JOB_STATES = ['Starting', 'Running', 'Paused', 'Completed', 'Failed', 'Cancelled'] as const;
export type JobState = (typeof JOB_STATES)[number];
// Starting: the executor is checking for overlapping jobs; no run yet.
export const ACTIVE_STATES: JobState[] = ['Starting', 'Running', 'Paused'];
export const FINAL_STATES: JobState[] = ['Completed', 'Failed', 'Cancelled'];
export const RUN_REASONS = ['start', 'continue'] as const;
export const RUN_STATUSES = ['running', 'suspended', 'finished', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface JobRecord {
  id: JobId;
  tenantId: TenantId;
  // Set by callers that may retry creating the same job (e.g. a replayed tool call); unique per tenant.
  idempotencyKey: string | null;
  // What the job is for; compared with other jobs' prompts to find overlaps.
  prompt: string;
  // How to do it (optional): given to the agent with the prompt, but not compared.
  instructions: string | null;
  state: JobState;
  // What the job is waiting on, when Paused (see Interruption in executor.ts).
  interrupt: any | null;
  // When a job held for an overlap is aborted if nobody has answered.
  holdUntil: string | null;
  pauseRequested: boolean;
  // What the job's tools read and write, for overlap detection.
  access: ToolAccess;
  // The Mastra run currently executing the job (see RunRecord).
  currentRunId: string | null;
  restartsWithoutToolCalls: number;
  // Set by the complete_job tool; the job completes when the run that set it ends.
  completionSummary: string | null;
  result: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// A Mastra run that executed (part of) a job. A job has one run at a time; a new run starts when the
// previous one ended without completing the job. Resuming or recovering a run keeps its run id.
export interface RunRecord {
  runId: string;
  tenantId: TenantId;
  jobId: JobId;
  reason: (typeof RUN_REASONS)[number];
  status: RunStatus;
  recoveries: number;
  toolCalls: number;
  startedAt: string;
  endedAt: string | null;
}

export interface JobEvent {
  jobId: JobId;
  at: string;
  type: string;
  message: string;
  // Structured data for events that carry it, e.g. { question, answer } on a 'resumed' event.
  payload: any | null;
}

export type NewJob = Pick<JobRecord, 'id' | 'tenantId' | 'prompt' | 'state' | 'access'> &
  Partial<Pick<JobRecord, 'instructions' | 'idempotencyKey'>>;
export type JobPatch = Partial<
  Pick<
    JobRecord,
    'state' | 'interrupt' | 'holdUntil' | 'pauseRequested' | 'restartsWithoutToolCalls' | 'completionSummary' | 'result' | 'error' | 'completedAt'
  >
>;

export interface Transition {
  // Only applies if the job is in one of these states.
  from: readonly JobState[];
  patch?: JobPatch;
  // Starts a new run and makes it the job's current run.
  startRun?: { runId: string; reason: RunRecord['reason'] };
  // Sets a run's status (and ends it, for anything but running/suspended).
  runStatus?: { runId: string; status: RunStatus };
  event?: { type: string; message: string; payload?: unknown };
}

export interface JobStore {
  // Creates the job, or returns the existing one with the same (tenant, idempotency key).
  insertJob(job: NewJob): Promise<{ job: JobRecord; created: boolean }>;
  getJob(tenantId: TenantId, id: JobId): Promise<JobRecord | undefined>;
  // Newest first. `before` continues a previous page.
  listJobs(tenantId: TenantId, options?: { states?: readonly JobState[]; limit?: number; before?: { createdAt: string; id: JobId } }): Promise<JobRecord[]>;
  // The one cross-tenant query: every job that was active when the last process stopped.
  listActiveJobsForRecovery(): Promise<JobRecord[]>;
  // Atomic and conditional: returns the updated job, or null if it wasn't in a `from` state.
  transition(tenantId: TenantId, id: JobId, t: Transition): Promise<JobRecord | null>;

  incrementRun(tenantId: TenantId, runId: string, field: 'recoveries' | 'toolCalls'): Promise<void>;
  getRun(tenantId: TenantId, runId: string): Promise<RunRecord | undefined>;
  // Oldest first.
  listRuns(tenantId: TenantId, jobIds: JobId[]): Promise<RunRecord[]>;

  addEvent(tenantId: TenantId, jobId: JobId, type: string, message: string, payload?: unknown): Promise<void>;
  // Oldest first, for the given jobs.
  listEvents(tenantId: TenantId, jobIds: JobId[]): Promise<JobEvent[]>;
  // The tenant's latest interrupt events, newest first (the jobs page's feed).
  listInterruptEvents(tenantId: TenantId, limit: number): Promise<JobEvent[]>;
}

const now = () => new Date().toISOString();
const isFinal = (s: RunStatus) => s !== 'running' && s !== 'suspended';

// ---------- In memory (unit tests) ----------

export function memoryJobStore(): JobStore {
  const jobs = new Map<string, JobRecord>(); // keyed by tenant + id
  const runs = new Map<string, RunRecord>();
  const events: Array<JobEvent & { tenantId: TenantId; seq: number }> = [];
  let seq = 0;
  const key = (tenantId: TenantId, id: JobId) => `${tenantId}\u0000${id}`;
  const copy = <T>(x: T): T => structuredClone(x);
  const byNewest = (a: JobRecord, b: JobRecord) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);

  return {
    insertJob: async (job) => {
      if (job.idempotencyKey) {
        const existing = [...jobs.values()].find((j) => j.tenantId === job.tenantId && j.idempotencyKey === job.idempotencyKey);
        if (existing) return { job: copy(existing), created: false };
      }
      const at = now();
      const record: JobRecord = {
        ...job,
        idempotencyKey: job.idempotencyKey ?? null,
        instructions: job.instructions ?? null,
        interrupt: null,
        holdUntil: null,
        pauseRequested: false,
        currentRunId: null,
        restartsWithoutToolCalls: 0,
        completionSummary: null,
        result: null,
        error: null,
        createdAt: at,
        updatedAt: at,
        completedAt: null,
      };
      jobs.set(key(job.tenantId, job.id), record);
      return { job: copy(record), created: true };
    },
    getJob: async (tenantId, id) => {
      const j = jobs.get(key(tenantId, id));
      return j && copy(j);
    },
    listJobs: async (tenantId, options = {}) =>
      [...jobs.values()]
        .filter((j) => j.tenantId === tenantId && (!options.states || options.states.includes(j.state)))
        .sort(byNewest)
        .filter((j) => !options.before || byNewest({ ...j } as JobRecord, { createdAt: options.before.createdAt, id: options.before.id } as JobRecord) > 0)
        .slice(0, options.limit ?? Infinity)
        .map(copy),
    listActiveJobsForRecovery: async () => [...jobs.values()].filter((j) => (['Starting', 'Running', 'Paused'] as JobState[]).includes(j.state)).map(copy),
    // No await between the check and the writes, so this is atomic within the process.
    transition: async (tenantId, id, t) => {
      const j = jobs.get(key(tenantId, id));
      if (!j || !t.from.includes(j.state)) return null;
      const at = now();
      Object.assign(j, copy(t.patch ?? {}), { updatedAt: at });
      if (t.runStatus) {
        const r = runs.get(t.runStatus.runId);
        if (r && r.tenantId === tenantId) Object.assign(r, { status: t.runStatus.status, endedAt: isFinal(t.runStatus.status) ? at : r.endedAt });
      }
      if (t.startRun) {
        runs.set(t.startRun.runId, { ...t.startRun, tenantId, jobId: id, status: 'running', recoveries: 0, toolCalls: 0, startedAt: at, endedAt: null });
        j.currentRunId = t.startRun.runId;
      }
      if (t.event) events.push({ tenantId, jobId: id, type: t.event.type, message: t.event.message, payload: copy(t.event.payload ?? null), at, seq: ++seq });
      return copy(j);
    },
    incrementRun: async (tenantId, runId, field) => {
      const r = runs.get(runId);
      if (r && r.tenantId === tenantId) r[field]++;
    },
    getRun: async (tenantId, runId) => {
      const r = runs.get(runId);
      return r && r.tenantId === tenantId ? copy(r) : undefined;
    },
    listRuns: async (tenantId, jobIds) => [...runs.values()].filter((r) => r.tenantId === tenantId && jobIds.includes(r.jobId)).map(copy),
    addEvent: async (tenantId, jobId, type, message, payload) =>
      void events.push({ tenantId, jobId, type, message, payload: copy(payload ?? null), at: now(), seq: ++seq }),
    listEvents: async (tenantId, jobIds) =>
      events.filter((e) => e.tenantId === tenantId && jobIds.includes(e.jobId)).map(({ tenantId: _t, seq: _s, ...e }) => copy(e)),
    listInterruptEvents: async (tenantId, limit) =>
      events
        .filter((e) => e.tenantId === tenantId && e.type === 'interrupt')
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit)
        .map(({ tenantId: _t, seq: _s, ...e }) => copy(e)),
  };
}

// ---------- Postgres (the app) ----------

export function pgJobStore(db: JobExecutorDb): JobStore {
  const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
  const toJob = (r: any): JobRecord => ({
    id: r.id,
    tenantId: r.tenant_id,
    idempotencyKey: r.idempotency_key,
    prompt: r.prompt,
    instructions: r.instructions,
    state: r.state,
    interrupt: r.interrupt ?? null,
    holdUntil: iso(r.hold_until),
    pauseRequested: r.pause_requested,
    access: r.access,
    currentRunId: r.current_run_id,
    restartsWithoutToolCalls: r.restarts_without_tool_calls,
    completionSummary: r.completion_summary,
    result: r.result,
    error: r.error,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    completedAt: iso(r.completed_at),
  });
  const toRun = (r: any): RunRecord => ({
    runId: r.run_id,
    tenantId: r.tenant_id,
    jobId: r.job_id,
    reason: r.reason,
    status: r.status,
    recoveries: r.recoveries,
    toolCalls: r.tool_calls,
    startedAt: iso(r.started_at)!,
    endedAt: iso(r.ended_at),
  });
  const toEvent = (e: any): JobEvent => ({ jobId: e.job_id, at: iso(e.at)!, type: e.type, message: e.message, payload: e.payload ?? null });
  const json = (v: unknown) => (v == null ? null : JSON.stringify(v));
  const patchColumns = (p: JobPatch) => {
    const cols: Record<string, unknown> = {};
    if ('state' in p) cols.state = p.state;
    if ('interrupt' in p) cols.interrupt = json(p.interrupt);
    if ('holdUntil' in p) cols.hold_until = p.holdUntil;
    if ('pauseRequested' in p) cols.pause_requested = p.pauseRequested;
    if ('restartsWithoutToolCalls' in p) cols.restarts_without_tool_calls = p.restartsWithoutToolCalls;
    if ('completionSummary' in p) cols.completion_summary = p.completionSummary;
    if ('result' in p) cols.result = p.result;
    if ('error' in p) cols.error = p.error;
    if ('completedAt' in p) cols.completed_at = p.completedAt;
    return cols;
  };

  return {
    insertJob: async (job) => {
      const inserted = await db
        .insertInto('jobs')
        .values({
          id: job.id,
          tenant_id: job.tenantId,
          idempotency_key: job.idempotencyKey ?? null,
          prompt: job.prompt,
          instructions: job.instructions ?? null,
          state: job.state,
          access: JSON.stringify(job.access),
          interrupt: null,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'idempotency_key']).doNothing())
        .returningAll()
        .executeTakeFirst();
      if (inserted) return { job: toJob(inserted), created: true };
      const existing = await db
        .selectFrom('jobs')
        .selectAll()
        .where('tenant_id', '=', job.tenantId)
        .where('idempotency_key', '=', job.idempotencyKey!)
        .executeTakeFirstOrThrow();
      return { job: toJob(existing), created: false };
    },
    getJob: async (tenantId, id) => {
      const r = await db.selectFrom('jobs').selectAll().where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
      return r && toJob(r);
    },
    listJobs: async (tenantId, options = {}) => {
      let q = db.selectFrom('jobs').selectAll().where('tenant_id', '=', tenantId);
      if (options.states) q = q.where('state', 'in', [...options.states]);
      if (options.before) {
        const { createdAt, id } = options.before;
        q = q.where(({ or, and, eb }) =>
          or([eb('created_at', '<', new Date(createdAt)), and([eb('created_at', '=', new Date(createdAt)), eb('id', '<', id)])]),
        );
      }
      q = q.orderBy('created_at', 'desc').orderBy('id', 'desc');
      if (options.limit) q = q.limit(options.limit);
      return (await q.execute()).map(toJob);
    },
    listActiveJobsForRecovery: async () =>
      (await db.selectFrom('jobs').selectAll().where('state', 'in', ['Starting', 'Running', 'Paused']).execute()).map(toJob),
    transition: async (tenantId, id, t) =>
      db.transaction().execute(async (tx) => {
        const cols: Record<string, unknown> = { ...patchColumns(t.patch ?? {}), updated_at: new Date() };
        if (t.startRun) cols.current_run_id = t.startRun.runId;
        const updated = await tx
          .updateTable('jobs')
          .set(cols as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', id)
          .where('state', 'in', [...t.from])
          .returningAll()
          .executeTakeFirst();
        if (!updated) return null; // lost the race (or wrong tenant): nothing is written
        if (t.runStatus) {
          await tx
            .updateTable('job_runs')
            .set({ status: t.runStatus.status, ...(isFinal(t.runStatus.status) ? { ended_at: new Date() } : {}) } as any)
            .where('tenant_id', '=', tenantId)
            .where('run_id', '=', t.runStatus.runId)
            .execute();
        }
        if (t.startRun) {
          await tx
            .insertInto('job_runs')
            .values({ run_id: t.startRun.runId, tenant_id: tenantId, job_id: id, reason: t.startRun.reason, status: 'running' })
            .execute();
        }
        if (t.event) {
          await tx
            .insertInto('job_events')
            .values({ tenant_id: tenantId, job_id: id, type: t.event.type, message: t.event.message, payload: json(t.event.payload) })
            .execute();
        }
        return toJob(updated);
      }),
    incrementRun: async (tenantId, runId, field) => {
      const col = field === 'recoveries' ? 'recoveries' : 'tool_calls';
      await db
        .updateTable('job_runs')
        .set((eb) => ({ [col]: eb(col, '+', 1) }) as any)
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', runId)
        .execute();
    },
    getRun: async (tenantId, runId) => {
      const r = await db.selectFrom('job_runs').selectAll().where('tenant_id', '=', tenantId).where('run_id', '=', runId).executeTakeFirst();
      return r && toRun(r);
    },
    listRuns: async (tenantId, jobIds) =>
      jobIds.length
        ? (
            await db
              .selectFrom('job_runs')
              .selectAll()
              .where('tenant_id', '=', tenantId)
              .where('job_id', 'in', jobIds)
              .orderBy('started_at')
              .orderBy('run_id')
              .execute()
          ).map(toRun)
        : [],
    addEvent: async (tenantId, jobId, type, message, payload) => {
      await db.insertInto('job_events').values({ tenant_id: tenantId, job_id: jobId, type, message, payload: json(payload) }).execute();
    },
    listEvents: async (tenantId, jobIds) =>
      jobIds.length
        ? (await db.selectFrom('job_events').selectAll().where('tenant_id', '=', tenantId).where('job_id', 'in', jobIds).orderBy('id').execute()).map(toEvent)
        : [],
    listInterruptEvents: async (tenantId, limit) =>
      (
        await db
          .selectFrom('job_events')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('type', '=', 'interrupt')
          .orderBy('id', 'desc')
          .limit(limit)
          .execute()
      ).map(toEvent),
  };
}
