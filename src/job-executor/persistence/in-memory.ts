// The in-memory JobStore, for unit tests. Data storage only: not to be confused with agent memory.
import { isFinalRunStatus, type JobEvent, type JobRecord, type JobState, type JobStore, type RunRecord, type TenantId, type JobId } from './istore';

const now = () => new Date().toISOString();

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
        if (r && r.tenantId === tenantId) Object.assign(r, { status: t.runStatus.status, endedAt: isFinalRunStatus(t.runStatus.status) ? at : r.endedAt });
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
