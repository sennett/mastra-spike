// HTTP surface for the Job Executor and its jobs page at /jobs-ui. Generic: nothing here knows
// what a job does. Custom routes can't live under /api (reserved for Mastra), so they sit under
// /jobs-executor.
import { registerApiRoute } from '@mastra/core/server';
import type { JobExecutor, OverlapChoice } from '../executor';
import { JOBS_UI_HTML } from './ui';

export function createJobRoutes(executor: JobExecutor, tenantId: string) {
  const run = async (c: any, fn: () => Promise<unknown>) => {
    try {
      return c.json({ ok: true, ...((await fn()) as object) });
    } catch (e: any) {
      return c.json({ error: e.message }, 400);
    }
  };

  return [
    registerApiRoute('/jobs-ui', {
      method: 'GET',
      handler: async (c) => c.html(JOBS_UI_HTML),
    }),

    registerApiRoute('/jobs-executor/state', {
      method: 'GET',
      handler: async (c) =>
        c.json({
          tenantId,
          jobs: await executor.getJobs(tenantId),
          interrupts: await executor.getInterruptFeed(tenantId),
        }),
    }),

    registerApiRoute('/jobs-executor/jobs', {
      method: 'POST',
      handler: async (c) => {
        // prompt: what the job is for (compared to find overlaps); instructions: how to do it (optional).
        const { prompt, instructions } = await c.req
          .json<{ prompt?: string; instructions?: string }>()
          .catch(() => ({}) as { prompt?: string; instructions?: string });
        if (!prompt) return c.json({ error: 'prompt is required' }, 400);
        const jobId = await executor.createJob({ prompt, tenantId, instructions });
        return c.json({ jobId, interrupt: (await executor.getJob(jobId))?.interrupt ?? null });
      },
    }),

    registerApiRoute('/jobs-executor/jobs/:id/pause', {
      method: 'POST',
      handler: async (c) => run(c, () => executor.pauseJob(c.req.param('id'))),
    }),

    registerApiRoute('/jobs-executor/jobs/:id/cancel', {
      method: 'POST',
      handler: async (c) => run(c, () => executor.cancelJob(c.req.param('id'), 'Cancelled from the jobs page')),
    }),

    registerApiRoute('/jobs-executor/jobs/:id/resolve-overlap', {
      method: 'POST',
      handler: async (c) => {
        const { choice } = await c.req.json<{ choice?: OverlapChoice }>().catch(() => ({}) as { choice?: OverlapChoice });
        if (!choice || !['abort', 'replace', 'run-both'].includes(choice)) {
          return c.json({ error: "choice must be 'abort', 'replace' or 'run-both'" }, 400);
        }
        return run(c, () => executor.resolveOverlap(c.req.param('id'), choice));
      },
    }),

    registerApiRoute('/jobs-executor/jobs/:id/resume', {
      method: 'POST',
      handler: async (c) => {
        const body = await c.req.json<{ answer?: string }>().catch(() => ({}) as { answer?: string });
        return run(c, () => executor.resumeJob(c.req.param('id'), body.answer));
      },
    }),
  ];
}
