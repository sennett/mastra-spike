// The provider as the Mastra server runs it: through the real Hono app, on a built-in route and a
// custom one. Every way a token can be wrong is covered in token.test.ts.
import { RequestContext } from '@mastra/core/request-context';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import { createHonoServer } from '@mastra/deployer/server';
import { describe, expect, it } from 'vitest';
import { TenantJwtAuth, tenantMayUse } from './provider';
import { tenantContextEntries, tenantIdFrom } from './tenant';
import { authedTestServer } from './testing';
import { signTenantToken } from './token';

// Never called: no test here runs the agent.
const TEST_MODEL = 'groq/openai/gpt-oss-20b';
const testAgent = () => new Agent({ id: 'agent', name: 'agent', instructions: 'Test agent.', model: TEST_MODEL });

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

  it('lets a valid token read and run the agent, and use its own memory', async () => {
    const call = await authedTestServer([], { agents: { agent: testAgent() } });
    expect((await call('GET', '/api/agents', { tenant: 'tenant-a' })).status).toBe(200);
    expect((await call('GET', '/api/agents/agent', { tenant: 'tenant-a' })).status).toBe(200);
    expect((await call('GET', '/api/memory/status?agentId=agent', { tenant: 'tenant-a' })).status).toBe(200);
  });

  it("refuses a valid token with 403 on built-in routes that would show every tenant's data", async () => {
    const call = await authedTestServer();
    expect((await call('GET', '/api/observability/traces', { tenant: 'tenant-a' })).status).toBe(403);
    expect((await call('GET', '/api/logs', { tenant: 'tenant-a' })).status).toBe(403);
    expect((await call('GET', '/api/workflows', { tenant: 'tenant-a' })).status).toBe(403);
  });

  it('refuses a valid token with 403 on agent routes that change the agent every tenant shares', async () => {
    const agent = testAgent();
    const call = await authedTestServer([], { agents: { agent } });
    const model = await call('POST', '/api/agents/agent/model', { tenant: 'tenant-b', body: { provider: 'openai', modelId: 'gpt-5' } });
    expect(model.status).toBe(403);
    expect((await call('POST', '/api/agents/agent/model/reset', { tenant: 'tenant-b' })).status).toBe(403);
    expect((await call('POST', '/api/agents/agent/instructions/enhance', { tenant: 'tenant-b', body: { instructions: 'x', comment: 'y' } })).status).toBe(403);
    expect((await call('POST', '/api/agents/agent/tools/t/execute', { tenant: 'tenant-b', body: {} })).status).toBe(403);
    expect((await call('GET', '/api/agents/agent', { tenant: 'tenant-a' })).status).toBe(200);
    expect((agent as any).model).toBe(TEST_MODEL);
  });

  it("protects and closes the built-in routes wherever the server mounts them (apiPrefix)", async () => {
    const call = await authedTestServer([whoami], { apiPrefix: '/v1' });
    // Mastra on its own protects only /api/*, so without the provider's own rule these would be open.
    expect((await call('GET', '/v1/agents')).status).toBe(401);
    expect((await call('GET', '/v1/logs', { tenant: 'tenant-a' })).status).toBe(403);
    expect((await call('GET', '/v1/agents', { tenant: 'tenant-a' })).status).toBe(200);
    expect((await call('GET', '/whoami', { tenant: 'tenant-a' })).status).toBe(200);
  });
});

describe('routes that answer without a token', () => {
  // Every route Mastra's dev server mounts outside the API prefix, called without a token. All but
  // one are shells or metadata with no data. The exception, POST /__restart-active-workflow-runs,
  // is the dev server's own: `mastra dev` calls it without a token after each start to recover
  // interrupted runs, so it must stay open (see AGENTS.md). A new open route fails this test.
  it('are only the known shells, metadata and the dev restart route', async () => {
    const mastra = new Mastra({ logger: false, server: { auth: new TenantJwtAuth({ secret: 'test-secret-that-is-at-least-32-characters-long' }) } });
    const app = await createHonoServer(mastra, { tools: {}, isDev: true });
    const routes = new Set(app.routes.filter((r) => r.method !== 'ALL' && !r.path.startsWith('/api/')).map((r) => `${r.method} ${r.path}`));
    const open: string[] = [];
    for (const route of routes) {
      const [method, path] = route.split(' ');
      const res = await app.request(path.replace(/:[^/]+/g, 'x').replace(/\*$/, 'anything'), { method });
      if (res.status !== 401) open.push(route);
    }
    expect(open.sort()).toEqual([
      'GET /*', // Studio's shell
      'GET /.well-known/oauth-protected-resource',
      'GET /.well-known/oauth-protected-resource/api/mcp',
      'GET /api', // Studio's shell
      'GET /health',
      'GET /swagger-ui', // the page only; the spec under /api needs a token
      'POST /__restart-active-workflow-runs', // dev server only: restarts every tenant's active runs
    ]);
  });
});

describe('tenantMayUse', () => {
  it('allows the custom routes, memory, and reading and running agents, and nothing else built in', () => {
    expect(tenantMayUse('POST', '/jobs-executor/jobs')).toBe(true);
    expect(tenantMayUse('GET', '/api/agents')).toBe(true);
    expect(tenantMayUse('GET', '/api/agents/agent')).toBe(true);
    for (const run of ['generate', 'stream', 'resume-stream']) expect(tenantMayUse('POST', `/api/agents/agent/${run}`)).toBe(true);
    expect(tenantMayUse('GET', '/api/memory/threads')).toBe(true);
    expect(tenantMayUse('POST', '/api/memory/threads')).toBe(true);

    expect(tenantMayUse('POST', '/api/agents/agent/model')).toBe(false);
    expect(tenantMayUse('POST', '/api/agents/agent/models/reorder')).toBe(false);
    expect(tenantMayUse('POST', '/api/agents/agent/instructions/enhance')).toBe(false);
    expect(tenantMayUse('GET', '/api/agents/agent/stream')).toBe(false);
    expect(tenantMayUse('GET', '/api/observability/traces')).toBe(false);
    expect(tenantMayUse('GET', '/api/logs')).toBe(false);
    expect(tenantMayUse('GET', '/api')).toBe(false);
    expect(tenantMayUse('GET', '/api/agentsx')).toBe(false);
    expect(tenantMayUse('GET', '/api/memoryx')).toBe(false);
  });

  it('uses the given apiPrefix', () => {
    expect(tenantMayUse('GET', '/v1/logs', '/v1')).toBe(false);
    expect(tenantMayUse('GET', '/api/logs', '/v1')).toBe(true);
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
