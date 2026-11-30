// The Postgres JobStore, for the app: Kysely access to the `job_executor` schema (created by this
// domain's dbmate migrations, in ./migrations) and the adapter on top of it.
import type { ColumnType, Generated } from 'kysely';
import { createSchemaDb } from '../../shared/persistence';
import { isFinalRunStatus, type JobEvent, type JobPatch, type JobRecord, type JobStore, type RunRecord } from './istore';

export const JOB_EXECUTOR_SCHEMA = 'job_executor';

type Json = ColumnType<unknown, string | null, string | null>;
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface JobExecutorDatabase {
  jobs: {
    id: string;
    tenant_id: string;
    idempotency_key: string | null;
    prompt: string;
    instructions: string | null;
    state: string;
    interrupt: Json;
    hold_until: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
    pause_requested: Generated<boolean>;
    access: ColumnType<unknown, string, string>;
    current_run_id: string | null;
    restarts_without_tool_calls: Generated<number>;
    completion_summary: string | null;
    result: string | null;
    error: string | null;
    created_at: Timestamp;
    updated_at: Timestamp;
    completed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  };
  job_runs: {
    run_id: string;
    tenant_id: string;
    job_id: string;
    reason: string;
    status: string;
    recoveries: Generated<number>;
    tool_calls: Generated<number>;
    started_at: Timestamp;
    ended_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  };
  job_events: {
    id: Generated<string>;
    tenant_id: string;
    job_id: string;
    at: Timestamp;
    type: string;
    message: string;
    payload: Json;
  };
}

export function createJobExecutorDb(url?: string) {
  return createSchemaDb<JobExecutorDatabase>(JOB_EXECUTOR_SCHEMA, url);
}
export type JobExecutorDb = ReturnType<typeof createJobExecutorDb>;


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
            .set({ status: t.runStatus.status, ...(isFinalRunStatus(t.runStatus.status) ? { ended_at: new Date() } : {}) } as any)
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
