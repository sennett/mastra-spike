// HTTP surface for the Job Executor and its jobs page at /jobs-ui. Generic: nothing here knows
// what a job does. Custom routes can't live under /api (reserved for Mastra), so they sit under
// /jobs-executor.
import { registerApiRoute } from '@mastra/core/server';
import { tenantIdFrom } from '../../auth';
import { OVERLAP_CHOICES, type JobExecutor, type OverlapChoice } from '../executor';
import { ACTIVE_STATES, FINAL_STATES } from '../persistence';
import { JOBS_UI_HTML } from './ui';

// How many finished jobs the jobs page shows; older ones are paged through /jobs-executor/jobs.
const RECENT_FINISHED = 10;

// The tenant of the request: set by the server's auth from the bearer token. See src/auth.
const tenantOf = (c: any) => tenantIdFrom(c.get('requestContext'));

export function createJobRoutes(executor: JobExecutor) {
  const run = async (c: any, fn: () => Promise<unknown>) => {
    try {
      return c.json({ ok: true, ...((await fn()) as object) });
    } catch (e: any) {
      return c.json({ error: e.message }, 400);
    }
  };

  return [
    // The page itself is public: it holds no data. It reads the token from its URL fragment
    // (/jobs-ui#token=…) and sends it with every call, and those calls are all behind auth.
    registerApiRoute('/jobs-ui', {
      method: 'GET',
      requiresAuth: false,
      handler: async (c) => c.html(JOBS_UI_HTML),
    }),

    // What the jobs page polls: every active job plus the most recent finished ones, in detail
    // (events and runs fetched for all of them in two queries), and the interrupt feed.
    registerApiRoute('/jobs-executor/state', {
      method: 'GET',
      handler: async (c) => {
        const tenantId = tenantOf(c);
        const [active, finished] = await Promise.all([
          executor.listJobs(tenantId, { states: ACTIVE_STATES, limit: 100 }),
          executor.listJobs(tenantId, { states: FINAL_STATES, limit: RECENT_FINISHED }),
        ]);
        const jobs = [...active, ...finished].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
        return c.json({ tenantId, jobs: await executor.getJobDetails(tenantId, jobs), interrupts: await executor.getInterruptFeed(tenantId) });
      },
    }),

    // Every job, a page at a time, newest first, without events or runs. Pass the last job of a page
    // as ?beforeCreatedAt=…&beforeId=… for the next.
    registerApiRoute('/jobs-executor/jobs', {
      method: 'GET',
      handler: async (c) => {
        const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 200);
        const beforeCreatedAt = c.req.query('beforeCreatedAt');
        const beforeId = c.req.query('beforeId');
        const before = beforeCreatedAt && beforeId ? { createdAt: beforeCreatedAt, id: beforeId } : undefined;
        return c.json({ jobs: await executor.listJobs(tenantOf(c), { limit, before }) });
      },
    }),

    registerApiRoute('/jobs-executor/jobs/:id', {
      method: 'GET',
      handler: async (c) => {
        const job = await executor.getJob(tenantOf(c), c.req.param('id'));
        return job ? c.json(job) : c.json({ error: 'No such job' }, 404);
      },
    }),

    registerApiRoute('/jobs-executor/jobs', {
      method: 'POST',
      handler: async (c) => {
        // prompt: what the job is for (compared to find overlaps); instructions: how to do it (optional).
        const { prompt, instructions } = await c.req
          .json<{ prompt?: string; instructions?: string }>()
          .catch(() => ({}) as { prompt?: string; instructions?: string });
        if (!prompt) return c.json({ error: 'prompt is required' }, 400);
        const tenantId = tenantOf(c);
        const jobId = await executor.createJob({ prompt, tenantId, instructions });
        return c.json({ jobId, interrupt: (await executor.getJob(tenantId, jobId))?.interrupt ?? null });
      },
    }),

    registerApiRoute('/jobs-executor/jobs/:id/pause', {
      method: 'POST',
      handler: async (c) => run(c, () => executor.pauseJob(tenantOf(c), c.req.param('id'))),
    }),

    registerApiRoute('/jobs-executor/jobs/:id/cancel', {
      method: 'POST',
      handler: async (c) => run(c, () => executor.cancelJob(tenantOf(c), c.req.param('id'), 'Cancelled from the jobs page')),
    }),

    registerApiRoute('/jobs-executor/jobs/:id/resolve-overlap', {
      method: 'POST',
      handler: async (c) => {
        const { choice } = await c.req.json<{ choice?: OverlapChoice }>().catch(() => ({}) as { choice?: OverlapChoice });
        if (!choice || !OVERLAP_CHOICES.includes(choice)) return c.json({ error: `choice must be one of: ${OVERLAP_CHOICES.join(', ')}` }, 400);
        return run(c, () => executor.resolveOverlap(tenantOf(c), c.req.param('id'), choice));
      },
    }),

    registerApiRoute('/jobs-executor/jobs/:id/resume', {
      method: 'POST',
      handler: async (c) => {
        const body = await c.req.json<{ answer?: string }>().catch(() => ({}) as { answer?: string });
        return run(c, () => executor.resumeJob(tenantOf(c), c.req.param('id'), body.answer));
      },
    }),
  ];
}
