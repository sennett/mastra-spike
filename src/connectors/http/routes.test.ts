// The connectors routes on the Mastra server, behind the auth domain's provider: every route but the
// page refuses a request without a token, and each request acts for the tenant in its token. Every
// way a token can be wrong is covered in src/auth.
import type { ApiRoute } from '@mastra/core/server';
import { Mastra } from '@mastra/core/mastra';
import { createHonoServer } from '@mastra/deployer/server';
import { describe, expect, it } from 'vitest';
import { signTenantToken, TenantJwtAuth } from '../../auth';
import { memoryConnectorsStore } from '../persistence';
import { createConnectorRoutes } from './routes';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';
// Pages are static HTML with no data: they read the token from their URL fragment.
const PUBLIC_PAGES = ['/connectors-ui'];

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

describe('connectors routes', () => {
  it('refuses every route without a token with 401, except the connectors page', async () => {
    const routes = createConnectorRoutes(memoryConnectorsStore());
    const call = await serve(routes);

    for (const route of routes) {
      const { status } = await call(route.method, route.path.replace(':name', 'gmail').replace(':action', 'revoke'));
      expect(status, `${route.method} ${route.path}`).toBe(PUBLIC_PAGES.includes(route.path) ? 200 : 401);
    }
    expect(routes.filter((r) => r.requiresAuth === false).map((r) => r.path)).toEqual(PUBLIC_PAGES);
  });

  it("acts for the tenant in the token: one tenant's reset and revoke leave another tenant alone", async () => {
    const call = await serve(createConnectorRoutes(memoryConnectorsStore()));
    const before = await (await call('GET', '/connectors/state', { tenant: 'tenant-b' })).json();

    expect((await call('POST', '/connectors/reset', { tenant: 'tenant-a', body: { emails: ['msg-001'], latencyMs: 0 } })).status).toBe(200);
    expect((await call('POST', '/connectors/gmail/revoke', { tenant: 'tenant-a' })).status).toBe(200);

    const a = await (await call('GET', '/connectors/state', { tenant: 'tenant-a' })).json();
    expect(a).toMatchObject({ tenantId: 'tenant-a', toolLatencyMs: 0 });
    expect(a.emails).toHaveLength(1);
    expect(a.tokens.gmail).toBe(false);

    const b = await (await call('GET', '/connectors/state', { tenant: 'tenant-b' })).json();
    expect(b).toEqual(before);
    expect(b.tenantId).toBe('tenant-b');
  });
});
