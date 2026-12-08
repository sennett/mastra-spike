// The connectors routes on the Mastra server, behind the auth domain's provider: every route but the
// page refuses a request without a token, and each request acts for the tenant in its token. Every
// way a token can be wrong is covered in src/auth.
import { describe, expect, it } from 'vitest';
import { authedTestServer, expectEveryRouteNeedsAToken } from '../../auth/testing';
import { memoryConnectorsStore } from '../persistence';
import { createConnectorRoutes } from './routes';

// Pages are static HTML with no data: they read the token from their URL fragment.
const PUBLIC_PAGES = ['/connectors-ui'];

describe('connectors routes', () => {
  it('refuses every route without a token with 401, except the connectors page', async () => {
    await expectEveryRouteNeedsAToken(createConnectorRoutes(memoryConnectorsStore()), PUBLIC_PAGES, (p) => p.replace(':name', 'gmail').replace(':action', 'revoke'));
  });

  it("acts for the tenant in the token: one tenant's reset and revoke leave another tenant alone", async () => {
    const call = await authedTestServer(createConnectorRoutes(memoryConnectorsStore()));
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
