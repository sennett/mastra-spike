// The jobs routes on the Mastra server, behind the auth domain's provider: every route but the page
// refuses a request without a token, and each request acts for the tenant in its token. Every way a
// token can be wrong is covered in src/auth.
import type { ApiRoute } from '@mastra/core/server';
import { Mastra } from '@mastra/core/mastra';
import { createHonoServer } from '@mastra/deployer/server';
import { describe, expect, it } from 'vitest';
import { signTenantToken, TenantJwtAuth } from '../../auth';
import { setupExecutor } from '../test-support/fakes';
import { createJobRoutes } from './routes';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';
// Pages are static HTML with no data: they read the token from their URL fragment.
const PUBLIC_PAGES = ['/jobs-ui'];

async function serve(routes: ApiRoute[]) {
  const mastra = new Mastra({ logger: false, server: { auth: new TenantJwtAuth({ secret: SECRET }), apiRoutes: routes } });
  const app = await createHonoServer(mastra, { tools: {} });
  return async (method: string, path: string, { tenant, body }: { tenant?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (tenant) headers.authorization = `Bearer ${await signTenantToken(tenant, { secret: SECRET })}`;
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: () => res.json() as Promise<any> };
  };
}

describe('jobs routes', () => {
  it('refuses every route without a token with 401, except the jobs page', async () => {
    const routes = createJobRoutes(setupExecutor().executor);
    const call = await serve(routes);

    for (const route of routes) {
      const { status } = await call(route.method, route.path.replace(/:[^/]+/g, 'job-x'));
      expect(status, `${route.method} ${route.path}`).toBe(PUBLIC_PAGES.includes(route.path) ? 200 : 401);
    }
    expect(routes.filter((r) => r.requiresAuth === false).map((r) => r.path)).toEqual(PUBLIC_PAGES);
  });

  it('acts for the tenant in the token: one tenant never sees or changes another tenant\'s jobs', async () => {
    const call = await serve(createJobRoutes(setupExecutor().executor));

    const created = await call('POST', '/jobs-executor/jobs', { tenant: 'tenant-a', body: { prompt: 'Tidy up the store' } });
    expect(created.status).toBe(200);
    const { jobId } = await created.json();

    expect((await call('GET', `/jobs-executor/jobs/${jobId}`, { tenant: 'tenant-a' })).status).toBe(200);
    expect((await (await call('GET', '/jobs-executor/state', { tenant: 'tenant-a' })).json()).tenantId).toBe('tenant-a');

    expect((await call('GET', `/jobs-executor/jobs/${jobId}`, { tenant: 'tenant-b' })).status).toBe(404);
    expect((await (await call('GET', '/jobs-executor/jobs', { tenant: 'tenant-b' })).json()).jobs).toEqual([]);
    expect((await (await call('GET', '/jobs-executor/state', { tenant: 'tenant-b' })).json()).jobs).toEqual([]);
    expect((await call('POST', `/jobs-executor/jobs/${jobId}/cancel`, { tenant: 'tenant-b' })).status).toBe(400);

    const stillThere = await (await call('GET', `/jobs-executor/jobs/${jobId}`, { tenant: 'tenant-a' })).json();
    expect(stillThere.state).not.toBe('Cancelled');
  });
});
