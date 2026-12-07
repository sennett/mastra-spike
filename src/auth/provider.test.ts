// The provider as the Mastra server runs it: through the real Hono app, on a built-in route and a
// custom one. Every way a token can be wrong is covered in token.test.ts.
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { registerApiRoute } from '@mastra/core/server';
import { createHonoServer } from '@mastra/deployer/server';
import { describe, expect, it } from 'vitest';
import { TenantJwtAuth } from './provider';
import { tenantContextEntries, tenantIdFrom } from './tenant';
import { signTenantToken } from './token';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';

async function server() {
  const mastra = new Mastra({
    logger: false,
    server: {
      auth: new TenantJwtAuth({ secret: SECRET }),
      apiRoutes: [
        registerApiRoute('/whoami', { method: 'GET', handler: async (c) => c.json({ tenantId: tenantIdFrom(c.get('requestContext')) }) }),
      ],
    },
  });
  const app = await createHonoServer(mastra, { tools: {} });
  return (path: string, headers: Record<string, string> = {}) => app.request(path, { headers });
}

describe('TenantJwtAuth on the Mastra server', () => {
  it('refuses a request without a token with 401, on custom and built-in routes', async () => {
    const get = await server();
    expect((await get('/whoami')).status).toBe(401);
    expect((await get('/api/agents')).status).toBe(401);
  });

  it('refuses an invalid token with 401', async () => {
    const get = await server();
    const forged = await signTenantToken('tenant-a', { secret: 'a-different-secret-that-is-32-characters' });
    expect((await get('/whoami', { authorization: `Bearer ${forged}` })).status).toBe(401);
    expect((await get('/whoami', { authorization: 'tenant-a' })).status).toBe(401);
  });

  it("hands the token's tenant to the route", async () => {
    const get = await server();
    const res = await get('/whoami', { authorization: `Bearer ${await signTenantToken('tenant-a', { secret: SECRET })}` });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenantId: 'tenant-a' });
  });

  it('lets a valid token through to the built-in routes', async () => {
    const get = await server();
    const res = await get('/api/agents', { authorization: `Bearer ${await signTenantToken('tenant-a', { secret: SECRET })}` });
    expect(res.status).toBe(200);
  });
});

describe('tenantIdFrom', () => {
  it('reads the tenant a run was started for', () => {
    expect(tenantIdFrom(new RequestContext(tenantContextEntries('tenant-a')))).toBe('tenant-a');
  });

  it('throws when there is none, rather than falling back to a default', () => {
    expect(() => tenantIdFrom(new RequestContext())).toThrow(/No tenant/);
    expect(() => tenantIdFrom(undefined)).toThrow(/No tenant/);
  });

  it('ignores a plain tenantId key, which a client could set in a request body', () => {
    expect(() => tenantIdFrom(new RequestContext([['tenantId', 'tenant-b']]))).toThrow(/No tenant/);
  });
});
