// HTTP surface for the Jobs Executor + a quick-and-dirty jobs dashboard at /jobs-ui.
// Custom routes can't live under /api (reserved for Mastra), so they sit under /jobs-executor.

import { registerApiRoute } from '@mastra/core/server';
import { CONNECTORS, drive, gmail, simulation, tokenStore, type ConnectorName, type InboxSpec } from './connectors';
import { jobExecutor, publicJob, type Interruption, type OverlapChoice } from './executor';
import { DEMO_TENANT } from '../mastra/tools/job-tools';
import { JOBS_UI_HTML } from './ui';

// Simulates the webhook the surface would receive: keep a feed of interrupts for the UI.
const interruptFeed: Array<Interruption & { at: string }> = [];
jobExecutor.registerInterruptListener((i) => {
  interruptFeed.unshift({ ...i, at: new Date().toISOString() });
  interruptFeed.splice(50);
  console.log(`[jobs] interrupt listener: ${i.jobId} ${i.kind} - ${i.reason}`);
});

const isConnector = (c: string): c is ConnectorName => (CONNECTORS as string[]).includes(c);

export const jobRoutes = [
  registerApiRoute('/jobs-ui', {
    method: 'GET',
    handler: async (c) => c.html(JOBS_UI_HTML),
  }),

  registerApiRoute('/jobs-executor/state', {
    method: 'GET',
    handler: async (c) => {
      const all = gmail.all(DEMO_TENANT);
      return c.json({
        tenantId: DEMO_TENANT,
        jobs: jobExecutor.getJobs(DEMO_TENANT).map(publicJob),
        connectors: tokenStore.status(DEMO_TENANT),
        inbox: {
          total: all.length,
          archived: all.filter((e) => e.archived).length,
          emails: all.map((e) => ({ id: e.id, archived: e.archived })),
          toolLatencyMs: simulation.latencyMs(DEMO_TENANT),
        },
        digest: drive.digest(DEMO_TENANT),
        interrupts: interruptFeed,
      });
    },
  }),

  registerApiRoute('/jobs-executor/jobs', {
    method: 'POST',
    handler: async (c) => {
      const { prompt } = await c.req.json<{ prompt?: string }>();
      if (!prompt) return c.json({ error: 'prompt is required' }, 400);
      const total = gmail.listInbox(DEMO_TENANT).length;
      const jobId = await jobExecutor.createJob({ prompt, tenantId: DEMO_TENANT }, total);
      return c.json({ jobId, interrupt: jobExecutor.getJob(jobId)?.interrupt ?? null });
    },
  }),

  registerApiRoute('/jobs-executor/jobs/:id/pause', {
    method: 'POST',
    handler: async (c) => {
      try {
        jobExecutor.pauseJob(c.req.param('id'));
        return c.json({ ok: true });
      } catch (e: any) {
        return c.json({ error: e.message }, 400);
      }
    },
  }),

  registerApiRoute('/jobs-executor/jobs/:id/cancel', {
    method: 'POST',
    handler: async (c) => {
      try {
        jobExecutor.cancelJob(c.req.param('id'), 'Cancelled from the jobs page');
        return c.json({ ok: true });
      } catch (e: any) {
        return c.json({ error: e.message }, 400);
      }
    },
  }),

  registerApiRoute('/jobs-executor/jobs/:id/resolve-overlap', {
    method: 'POST',
    handler: async (c) => {
      const { choice } = await c.req.json<{ choice?: OverlapChoice }>().catch(() => ({}) as { choice?: OverlapChoice });
      if (!choice || !['abort', 'replace', 'run-both'].includes(choice)) {
        return c.json({ error: "choice must be 'abort', 'replace' or 'run-both'" }, 400);
      }
      try {
        return c.json({ ok: true, ...jobExecutor.resolveOverlap(c.req.param('id'), choice) });
      } catch (e: any) {
        return c.json({ error: e.message }, 400);
      }
    },
  }),

  registerApiRoute('/jobs-executor/jobs/:id/resume', {
    method: 'POST',
    handler: async (c) => {
      const body = await c.req.json<{ answer?: string }>().catch(() => ({}) as { answer?: string });
      try {
        jobExecutor.resumeJob(c.req.param('id'), body.answer);
        return c.json({ ok: true });
      } catch (e: any) {
        return c.json({ error: e.message }, 400);
      }
    },
  }),

  // Stand-ins for the OAuth flows of the dummy Gmail / Drive services.
  registerApiRoute('/jobs-executor/connectors/:name/:action', {
    method: 'POST',
    handler: async (c) => {
      const name = c.req.param('name');
      const action = c.req.param('action');
      if (!isConnector(name)) return c.json({ error: `Unknown connector ${name}` }, 400);
      if (action === 'grant') tokenStore.grant(DEMO_TENANT, name);
      else if (action === 'revoke') tokenStore.revoke(DEMO_TENANT, name);
      else return c.json({ error: `Unknown action ${action}` }, 400);
      return c.json({ ok: true, connectors: tokenStore.status(DEMO_TENANT) });
    },
  }),

  // Resets the fake inbox, Drive digest, tokens and tool sleep (jobs are kept). With no body it
  // restores the manual defaults (10 emails, 20s per tool call). Integration tests pass
  // { emails: ['msg-001', ...] | 'all', latencyMs } for the smallest setup that proves their point.
  registerApiRoute('/jobs-executor/reset', {
    method: 'POST',
    handler: async (c) => {
      const body = await c.req.json<{ emails?: InboxSpec; latencyMs?: number }>().catch(() => ({}) as { emails?: InboxSpec; latencyMs?: number });
      try {
        gmail.reset(DEMO_TENANT, body.emails);
      } catch (e: any) {
        return c.json({ error: e.message }, 400);
      }
      drive.reset(DEMO_TENANT);
      tokenStore.reset(DEMO_TENANT);
      simulation.reset(DEMO_TENANT);
      simulation.configure(DEMO_TENANT, { latencyMs: body.latencyMs });
      return c.json({ ok: true, emails: gmail.all(DEMO_TENANT).length, toolLatencyMs: simulation.latencyMs(DEMO_TENANT) });
    },
  }),
];
