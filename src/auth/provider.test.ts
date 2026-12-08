// The provider as the Mastra server runs it: through the real Hono app, on a built-in route and a
// custom one. Every way a token can be wrong is covered in token.test.ts.
import { RequestContext } from '@mastra/core/request-context';
import { registerApiRoute } from '@mastra/core/server';
import { describe, expect, it } from 'vitest';
import { tenantMayUse } from './provider';
import { tenantContextEntries, tenantIdFrom } from './tenant';
import { authedTestServer } from './testing';
import { signTenantToken } from './token';

const whoami = registerApiRoute('/whoami', { method: 'GET', handler: async (c) => c.json({ tenantId: tenantIdFrom(c.get('requestContext')) }) });

describe('TenantJwtAuth on the Mastra server', () => {
  it('refuses a request without a token with 401, on custom and built-in routes', async () => {
    const call = await authedTestServer([whoami]);
    expect((await call('GET', '/whoami')).status).toBe(401);
    expect((await call('GET', '/api/agents')).status).toBe(401);
  });

  it('refuses an invalid token with 401', async () => {
    const call = await authedTestServer([whoami]);
    const forged = await signTenantToken('tenant-a', { secret: 'a-different-secret-that-is-32-characters' });
    expect((await call('GET', '/whoami', { headers: { authorization: `Bearer ${forged}` } })).status).toBe(401);
    expect((await call('GET', '/whoami', { headers: { authorization: 'tenant-a' } })).status).toBe(401);
  });

  it("hands the token's tenant to the route", async () => {
    const call = await authedTestServer([whoami]);
    const res = await call('GET', '/whoami', { tenant: 'tenant-a' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenantId: 'tenant-a' });
  });

  it('lets a valid token through to the tenant-scoped built-in routes', async () => {
    const call = await authedTestServer();
    expect((await call('GET', '/api/agents', { tenant: 'tenant-a' })).status).toBe(200);
    expect((await call('GET', '/api/memory/threads?resourceId=tenant-a', { tenant: 'tenant-a' })).status).not.toBe(403);
  });

  it("refuses a valid token with 403 on built-in routes that would show every tenant's data", async () => {
    const call = await authedTestServer();
    expect((await call('GET', '/api/observability/traces', { tenant: 'tenant-a' })).status).toBe(403);
    expect((await call('GET', '/api/logs', { tenant: 'tenant-a' })).status).toBe(403);
    expect((await call('GET', '/api/workflows', { tenant: 'tenant-a' })).status).toBe(403);
  });
});

describe('tenantMayUse', () => {
  it('allows the custom routes and the tenant-scoped built-in families, and nothing else under /api', () => {
    expect(tenantMayUse('/jobs-executor/jobs')).toBe(true);
    expect(tenantMayUse('/api/agents/agent/stream')).toBe(true);
    expect(tenantMayUse('/api/memory/threads')).toBe(true);
    expect(tenantMayUse('/api/observability/traces')).toBe(false);
    expect(tenantMayUse('/api/logs')).toBe(false);
    expect(tenantMayUse('/api')).toBe(false);
    expect(tenantMayUse('/api/agentsx')).toBe(false);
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
