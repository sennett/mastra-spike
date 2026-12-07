// The Job Executor's public interface: the only module other domains may import (enforced by
// `npm run lint:deps`). Importing it also creates the Job Executor's own Mastra instance and recovers
// any jobs a previous process left active.
//
// Today callers import this directly, in-process. Later the Job Executor becomes its own service and
// these functions become calls to its HTTP API, so the surface is small, async, serialisable, and
// scoped to a tenant on every call (over HTTP the tenant comes from the caller's bearer token).
import type { JobId, JobScope, OverlapChoice, TenantId } from './executor';
import { createJobRoutes } from './http/routes';
import { jobExecutor, jobExecutorMastra } from './mastra';

// Every job is a run of the Job Executor's own Mastra instance. Attached here, rather than as a side
// effect of importing mastra.ts, because the server bundler drops side-effect-only imports.
jobExecutor.attach(jobExecutorMastra);

// Reconnect jobs a previous process left Running or Paused to their Mastra runs.
void jobExecutor
  .recoverJobs()
  .then(({ recovered }) => recovered && console.log(`[jobs] recovered ${recovered} active job(s) after restart`))
  .catch((e) => console.error('[jobs] recovering jobs after restart failed', e));

export { OVERLAP_CHOICES } from './executor';
export type {
  Interruption,
  JobDetail,
  JobId,
  JobScope,
  JobState,
  JobSummary,
  OverlapChoice,
  OverlapDetected,
  OverlappingJob,
  TenantId,
} from './executor';

// Starts a job (or holds it, if it overlaps an active job: see `interrupt.kind === 'overlap'`). With an
// idempotency key, a repeat returns the job the first call created.
export async function createJob(scope: JobScope) {
  const id = await jobExecutor.createJob(scope);
  return (await jobExecutor.getJob(scope.tenantId, id))!;
}

// One job, with its events and runs. Undefined if it doesn't exist for this tenant.
export const getJob = (tenantId: TenantId, id: JobId) => jobExecutor.getJob(tenantId, id);
// A page of the tenant's jobs, newest first, without events or runs.
export const listJobs = (tenantId: TenantId, options?: Parameters<typeof jobExecutor.listJobs>[1]) => jobExecutor.listJobs(tenantId, options);
export const pauseJob = (tenantId: TenantId, id: JobId) => jobExecutor.pauseJob(tenantId, id);
export const resumeJob = (tenantId: TenantId, id: JobId, answer?: string) => jobExecutor.resumeJob(tenantId, id, answer);
export const cancelJob = (tenantId: TenantId, id: JobId, reason?: string) => jobExecutor.cancelJob(tenantId, id, reason);
export const resolveOverlap = (tenantId: TenantId, id: JobId, choice: OverlapChoice) => jobExecutor.resolveOverlap(tenantId, id, choice);
// In-process only: it won't survive the Job Executor becoming its own service.
export const registerInterruptListener = (listener: Parameters<typeof jobExecutor.registerInterruptListener>[0]) =>
  jobExecutor.registerInterruptListener(listener);

// The jobs page and /jobs-executor/* routes, for whichever server hosts them. Each request acts for
// the tenant in its bearer token, so the server must use src/auth's provider as its server.auth.
export const createJobExecutorRoutes = () => createJobRoutes(jobExecutor);
