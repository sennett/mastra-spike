// The jobs routes on the Mastra server, behind the auth domain's provider: every route but the page
// refuses a request without a token, and each request acts for the tenant in its token. Every way a
// token can be wrong is covered in src/auth.
import { describe, expect, it } from 'vitest';
import { authedTestServer, expectEveryRouteNeedsAToken } from '../../auth/testing';
import { setupExecutor } from '../test-support/fakes';
import { createJobRoutes } from './routes';

// Pages are static HTML with no data: they read the token from their URL fragment.
const PUBLIC_PAGES = ['/jobs-ui'];

describe('jobs routes', () => {
  it('refuses every route without a token with 401, except the jobs page', async () => {
    await expectEveryRouteNeedsAToken(createJobRoutes(setupExecutor().executor), PUBLIC_PAGES);
  });

  it('acts for the tenant in the token: one tenant never sees or changes another tenant\'s jobs', async () => {
    const call = await authedTestServer(createJobRoutes(setupExecutor().executor));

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
