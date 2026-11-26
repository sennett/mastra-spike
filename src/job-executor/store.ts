// Where jobs, their runs and their events are kept. One interface, two implementations: Postgres
// for the app (jobs survive restarts), in memory for unit tests. Both are held to the same
// contract (store.contract.ts).
//
// A job is executed by Mastra runs, recorded in `runs`. A job has at most one current run
// (`currentRunId`); a new run starts when the previous one ended without completing the job.
// Resuming or recovering a run keeps its run id.
import type { JobExecutorDb } from './db';

export type JobId = string;
export type TenantId = string;

// Starting: the executor is checking for overlapping jobs; no run yet.
export type JobState = 'Starting' | 'Running' | 'Paused' | 'Completed' | 'Failed' | 'Cancelled';
export const ACTIVE_STATES: JobState[] = ['Starting', 'Running', 'Paused'];
export const FINAL_STATES: JobState[] = ['Completed', 'Failed', 'Cancelled'];

export interface ToolAccess {
  reads: string[];
  writes: string[];
}

export interface JobRecord {
  id: JobId;
  tenantId: TenantId;
  // What the job is for; compared with other jobs' prompts to find overlaps.
  prompt: string;
  // How to do it (optional): given to the agent with the prompt, but not compared.
  instructions: string | null;
  state: JobState;
  // The interrupt the job is waiting on, when Paused (see executor.ts for its shape).
  interrupt: any | null;
  pauseRequested: boolean;
  access: ToolAccess;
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

export type RunStatus = 'running' | 'suspended' | 'finished' | 'failed' | 'cancelled';
export interface RunRecord {
  runId: string;
  jobId: JobId;
  reason: 'start' | 'continue';
  status: RunStatus;
  recoveries: number;
  toolCalls: number;
  startedAt: string;
  endedAt: string | null;
}

export interface JobEvent {
  at: string;
  type: string;
  message: string;
}

export type NewJob = Pick<JobRecord, 'id' | 'tenantId' | 'prompt' | 'state' | 'access'> & { instructions?: string | null };
export type JobPatch = Partial<Omit<JobRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

export interface JobStore {
  insertJob(job: NewJob): Promise<JobRecord>;
  updateJob(id: JobId, patch: JobPatch): Promise<JobRecord>;
  getJob(id: JobId): Promise<JobRecord | undefined>;
  // Newest first.
  listJobs(filter?: { tenantId?: TenantId; states?: JobState[] }): Promise<JobRecord[]>;

  // Inserts the run and makes it the job's current run, in one step.
  startRun(run: Pick<RunRecord, 'runId' | 'jobId' | 'reason'>): Promise<RunRecord>;
  updateRun(runId: string, patch: Partial<Pick<RunRecord, 'status' | 'endedAt'>>): Promise<void>;
  incrementRun(runId: string, field: 'recoveries' | 'toolCalls'): Promise<void>;
  getRun(runId: string): Promise<RunRecord | undefined>;
  listRuns(jobId: JobId): Promise<RunRecord[]>;

  addEvent(jobId: JobId, type: string, message: string): Promise<void>;
  listEvents(jobId: JobId): Promise<JobEvent[]>;
  // The latest interrupt events across a tenant's jobs, newest first (the jobs page's feed).
  listInterruptEvents(tenantId: TenantId, limit: number): Promise<Array<JobEvent & { jobId: JobId }>>;
}

const now = () => new Date().toISOString();

// ---------- In memory (unit tests) ----------

export function memoryJobStore(): JobStore {
  const jobs = new Map<JobId, JobRecord>();
  const runs = new Map<string, RunRecord>();
  const events: Array<JobEvent & { jobId: JobId; seq: number }> = [];
  let seq = 0;
  const mustGet = (id: JobId) => {
    const j = jobs.get(id);
    if (!j) throw new Error(`Unknown job ${id}`);
    return j;
  };
  const copy = <T>(x: T): T => structuredClone(x);

  return {
    insertJob: async (job) => {
      const at = now();
      const record: JobRecord = {
        ...job,
        instructions: job.instructions ?? null,
        interrupt: null,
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
      jobs.set(job.id, record);
      return copy(record);
    },
    updateJob: async (id, patch) => {
      const j = mustGet(id);
      Object.assign(j, copy(patch), { updatedAt: now() });
      return copy(j);
    },
    getJob: async (id) => {
      const j = jobs.get(id);
      return j && copy(j);
    },
    listJobs: async (filter = {}) =>
      [...jobs.values()]
        .filter((j) => (!filter.tenantId || j.tenantId === filter.tenantId) && (!filter.states || filter.states.includes(j.state)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .map(copy),
    startRun: async (run) => {
      const record: RunRecord = { ...run, status: 'running', recoveries: 0, toolCalls: 0, startedAt: now(), endedAt: null };
      runs.set(run.runId, record);
      Object.assign(mustGet(run.jobId), { currentRunId: run.runId, updatedAt: now() });
      return copy(record);
    },
    updateRun: async (runId, patch) => {
      const r = runs.get(runId);
      if (r) Object.assign(r, patch);
    },
    incrementRun: async (runId, field) => {
      const r = runs.get(runId);
      if (r) r[field]++;
    },
    getRun: async (runId) => {
      const r = runs.get(runId);
      return r && copy(r);
    },
    listRuns: async (jobId) => [...runs.values()].filter((r) => r.jobId === jobId).map(copy),
    addEvent: async (jobId, type, message) => void events.push({ jobId, type, message, at: now(), seq: ++seq }),
    listEvents: async (jobId) => events.filter((e) => e.jobId === jobId).map(({ at, type, message }) => ({ at, type, message })),
    listInterruptEvents: async (tenantId, limit) =>
      events
        .filter((e) => e.type === 'interrupt' && jobs.get(e.jobId)?.tenantId === tenantId)
        .sort((a, b) => b.seq - a.seq)
        .slice(0, limit)
        .map(({ jobId, at, type, message }) => ({ jobId, at, type, message })),
  };
}

// ---------- Postgres (the app) ----------

export function pgJobStore(db: JobExecutorDb): JobStore {
  const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());
  const toJob = (r: any): JobRecord => ({
    id: r.id,
    tenantId: r.tenant_id,
    prompt: r.prompt,
    instructions: r.instructions,
    state: r.state,
    interrupt: r.interrupt ?? null,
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
    jobId: r.job_id,
    reason: r.reason,
    status: r.status,
    recoveries: r.recoveries,
    toolCalls: r.tool_calls,
    startedAt: iso(r.started_at)!,
    endedAt: iso(r.ended_at),
  });
  const patchColumns = (p: JobPatch) => {
    const cols: Record<string, unknown> = {};
    if ('prompt' in p) cols.prompt = p.prompt;
    if ('state' in p) cols.state = p.state;
    if ('interrupt' in p) cols.interrupt = p.interrupt == null ? null : JSON.stringify(p.interrupt);
    if ('pauseRequested' in p) cols.pause_requested = p.pauseRequested;
    if ('access' in p) cols.access = JSON.stringify(p.access);
    if ('currentRunId' in p) cols.current_run_id = p.currentRunId;
    if ('restartsWithoutToolCalls' in p) cols.restarts_without_tool_calls = p.restartsWithoutToolCalls;
    if ('completionSummary' in p) cols.completion_summary = p.completionSummary;
    if ('result' in p) cols.result = p.result;
    if ('error' in p) cols.error = p.error;
    if ('completedAt' in p) cols.completed_at = p.completedAt;
    return cols;
  };

  return {
    insertJob: async (job) => {
      const r = await db
        .insertInto('jobs')
        .values({
          id: job.id,
          tenant_id: job.tenantId,
          prompt: job.prompt,
          instructions: job.instructions ?? null,
          state: job.state,
          access: JSON.stringify(job.access),
          interrupt: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return toJob(r);
    },
    updateJob: async (id, patch) => {
      const r = await db
        .updateTable('jobs')
        .set({ ...patchColumns(patch), updated_at: new Date() } as any)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirst();
      if (!r) throw new Error(`Unknown job ${id}`);
      return toJob(r);
    },
    getJob: async (id) => {
      const r = await db.selectFrom('jobs').selectAll().where('id', '=', id).executeTakeFirst();
      return r && toJob(r);
    },
    listJobs: async (filter = {}) => {
      let q = db.selectFrom('jobs').selectAll();
      if (filter.tenantId) q = q.where('tenant_id', '=', filter.tenantId);
      if (filter.states) q = q.where('state', 'in', filter.states);
      return (await q.orderBy('created_at', 'desc').orderBy('id', 'desc').execute()).map(toJob);
    },
    startRun: async (run) =>
      db.transaction().execute(async (tx) => {
        const r = await tx
          .insertInto('job_runs')
          .values({ run_id: run.runId, job_id: run.jobId, reason: run.reason, status: 'running' })
          .returningAll()
          .executeTakeFirstOrThrow();
        await tx.updateTable('jobs').set({ current_run_id: run.runId, updated_at: new Date() }).where('id', '=', run.jobId).execute();
        return toRun(r);
      }),
    updateRun: async (runId, patch) => {
      const cols: Record<string, unknown> = {};
      if (patch.status) cols.status = patch.status;
      if ('endedAt' in patch) cols.ended_at = patch.endedAt;
      await db.updateTable('job_runs').set(cols as any).where('run_id', '=', runId).execute();
    },
    incrementRun: async (runId, field) => {
      const col = field === 'recoveries' ? 'recoveries' : 'tool_calls';
      await db
        .updateTable('job_runs')
        .set((eb) => ({ [col]: eb(col, '+', 1) }) as any)
        .where('run_id', '=', runId)
        .execute();
    },
    getRun: async (runId) => {
      const r = await db.selectFrom('job_runs').selectAll().where('run_id', '=', runId).executeTakeFirst();
      return r && toRun(r);
    },
    listRuns: async (jobId) => (await db.selectFrom('job_runs').selectAll().where('job_id', '=', jobId).orderBy('started_at').execute()).map(toRun),
    addEvent: async (jobId, type, message) => {
      await db.insertInto('job_events').values({ job_id: jobId, type, message }).execute();
    },
    listEvents: async (jobId) =>
      (await db.selectFrom('job_events').select(['at', 'type', 'message']).where('job_id', '=', jobId).orderBy('id').execute()).map((e) => ({
        at: iso(e.at)!,
        type: e.type,
        message: e.message,
      })),
    listInterruptEvents: async (tenantId, limit) =>
      (
        await db
          .selectFrom('job_events as e')
          .innerJoin('jobs as j', 'j.id', 'e.job_id')
          .select(['e.job_id', 'e.at', 'e.type', 'e.message'])
          .where('j.tenant_id', '=', tenantId)
          .where('e.type', '=', 'interrupt')
          .orderBy('e.id', 'desc')
          .limit(limit)
          .execute()
      ).map((e) => ({ jobId: e.job_id, at: iso(e.at)!, type: e.type, message: e.message })),
  };
}
