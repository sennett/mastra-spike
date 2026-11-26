// The Job Executor's public interface: the only module other domains may import (enforced by
// `npm run lint:deps`). Importing it also creates the Job Executor's own Mastra instance and
// recovers any jobs a previous process left running.
//
// Today callers import this directly, in-process. Later the Job Executor becomes its own service
// and these functions become calls to its HTTP API, so the surface is small, async and serialisable.
import type { JobId, JobScope, JobView, OverlapChoice, TenantId } from './executor';
import { createJobRoutes } from './http/routes';
import { jobExecutor, jobExecutorMastra } from './mastra';
import { DEMO_TENANT } from './tenant';

// Every job is a run of the Job Executor's own Mastra instance. Attached here, rather than as a
// side effect of importing mastra.ts, because the server bundler drops side-effect-only imports.
jobExecutor.attach(jobExecutorMastra);

// Reconnect jobs a previous process left Running or Paused to their Mastra runs.
void jobExecutor
  .recoverJobs()
  .then(({ recovered }) => recovered && console.log(`[jobs] recovered ${recovered} active job(s) after restart`))
  .catch((e) => console.error('[jobs] recovering jobs after restart failed', e));

export { DEMO_TENANT };
export type { Interruption, JobId, JobScope, JobState, JobView, OverlapChoice, OverlappingJob, TenantId } from './executor';
export type PublicJob = JobView;

// Starts a job (or holds it, if it overlaps an active job: see `interrupt.kind === 'overlap'`).
export async function createJob(scope: JobScope): Promise<JobView> {
  const id = await jobExecutor.createJob(scope);
  return (await jobExecutor.getJob(id))!;
}

export const getJob = (id: JobId) => jobExecutor.getJob(id);
export const getJobs = (tenantId: TenantId) => jobExecutor.getJobs(tenantId);
export const pauseJob = (id: JobId) => jobExecutor.pauseJob(id);
export const resumeJob = (id: JobId, answer?: string) => jobExecutor.resumeJob(id, answer);
export const cancelJob = (id: JobId, reason?: string) => jobExecutor.cancelJob(id, reason);
export const resolveOverlap = (id: JobId, choice: OverlapChoice) => jobExecutor.resolveOverlap(id, choice);
export const registerInterruptListener = (listener: Parameters<typeof jobExecutor.registerInterruptListener>[0]) =>
  jobExecutor.registerInterruptListener(listener);

// The jobs page and /jobs-executor/* routes, for whichever server hosts the Job Executor.
export const jobExecutorRoutes = createJobRoutes(jobExecutor, DEMO_TENANT);
