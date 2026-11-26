// The Job Executor's public interface: the only module other domains may import (enforced by
// `npm run lint:deps`). Importing it also creates the Job Executor's own Mastra instance.
//
// Today callers import this directly, in-process. Later the Job Executor becomes its own service
// and these functions become calls to its HTTP API, so keep the surface small and serialisable.
import { gmail } from './connectors';
import { jobExecutor, publicJob, type JobId, type JobScope, type OverlapChoice } from './executor';
import { jobRoutes } from './http/routes';
import { jobExecutorMastra } from './mastra';

// Every job is a run of the Job Executor's own Mastra instance. Attached here, rather than as a
// side effect of importing mastra.ts, because the server bundler drops side-effect-only imports.
jobExecutor.attach(jobExecutorMastra);

export { DEMO_TENANT } from './tenant';
export type { Interruption, JobId, JobScope, JobState, OverlapChoice, OverlappingJob, TenantId } from './executor';

export type PublicJob = ReturnType<typeof publicJob>;

// Starts a job (or holds it, if it overlaps an active job: see `interrupt.kind === 'overlap'`).
export async function createJob(scope: JobScope): Promise<PublicJob> {
  // Today every job is an inbox-triage job; its size is the number of emails in the inbox.
  const total = gmail.listInbox(scope.tenantId).length;
  const id = await jobExecutor.createJob(scope, total);
  return publicJob(jobExecutor.getJob(id)!);
}

export function getJob(id: JobId): PublicJob | undefined {
  const job = jobExecutor.getJob(id);
  return job && publicJob(job);
}

export function getJobs(tenantId: string): PublicJob[] {
  return jobExecutor.getJobs(tenantId).map(publicJob);
}

export const pauseJob = (id: JobId) => jobExecutor.pauseJob(id);
export const resumeJob = (id: JobId, answer?: string) => jobExecutor.resumeJob(id, answer);
export const cancelJob = (id: JobId, reason?: string) => jobExecutor.cancelJob(id, reason);
export const resolveOverlap = (id: JobId, choice: OverlapChoice) => jobExecutor.resolveOverlap(id, choice);
export const registerInterruptListener = (listener: Parameters<typeof jobExecutor.registerInterruptListener>[0]) =>
  jobExecutor.registerInterruptListener(listener);

// The jobs page and /jobs-executor/* routes, for whichever server hosts the Job Executor.
export const jobExecutorRoutes = jobRoutes;
