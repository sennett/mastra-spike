// HTTP surface for the simulated connectors: their state, the OAuth stand-ins (grant/revoke), a
// reset for tests, and a small page at /connectors-ui. Mounted by whichever server hosts them.
import { registerApiRoute } from '@mastra/core/server';
import { tenantIdFrom } from '../../auth';
import { CONNECTORS, type ConnectorName, type InboxSpec } from '../fixtures';
import type { ConnectorsStore } from '../persistence';
import { CONNECTORS_UI_HTML } from './ui';

const isConnector = (c: string): c is ConnectorName => (CONNECTORS as string[]).includes(c);

// The tenant of the request: set by the server's auth from the bearer token. See src/auth.
const tenantOf = (c: any) => tenantIdFrom(c.get('requestContext'));

export function createConnectorRoutes(store: ConnectorsStore) {
  return [
    // The page itself is public: it holds no data. It reads the token from its URL fragment
    // (/connectors-ui#token=…) and sends it with every call, and those calls are all behind auth.
    registerApiRoute('/connectors-ui', {
      method: 'GET',
      requiresAuth: false,
      handler: async (c) => c.html(CONNECTORS_UI_HTML),
    }),

    registerApiRoute('/connectors/state', {
      method: 'GET',
      handler: async (c) => {
        const tenantId = tenantOf(c);
        return c.json({ tenantId, ...(await store.state(tenantId)) });
      },
    }),

    // Re-seeds the tenant: inbox, Drive digest, tokens and tool latency. With no body it restores
    // the manual defaults (10 emails, 20s per tool call). Tests pass { emails, latencyMs }.
    registerApiRoute('/connectors/reset', {
      method: 'POST',
      handler: async (c) => {
        const tenantId = tenantOf(c);
        const body = await c.req.json<{ emails?: InboxSpec; latencyMs?: number }>().catch(() => ({}) as { emails?: InboxSpec; latencyMs?: number });
        try {
          await store.reset(tenantId, body);
        } catch (e: any) {
          return c.json({ error: e.message }, 400);
        }
        const state = await store.state(tenantId);
        return c.json({ ok: true, emails: state.emails.length, toolLatencyMs: state.toolLatencyMs });
      },
    }),

    // Stand-ins for the OAuth flows of the fake Gmail / Drive services.
    registerApiRoute('/connectors/:name/:action', {
      method: 'POST',
      handler: async (c) => {
        const tenantId = tenantOf(c);
        const name = c.req.param('name');
        const action = c.req.param('action');
        if (!isConnector(name)) return c.json({ error: `Unknown connector ${name}` }, 400);
        if (action !== 'grant' && action !== 'revoke') return c.json({ error: `Unknown action ${action}` }, 400);
        await store.setToken(tenantId, name, action === 'grant');
        return c.json({ ok: true, tokens: (await store.state(tenantId)).tokens });
      },
    }),
  ];
}
