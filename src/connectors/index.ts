// The connectors domain's public interface: simulated external services (Gmail, Google Drive),
// their OAuth tokens, the agent tools that use them, and their HTTP routes. The only module other
// domains may import (enforced by `npm run lint:deps`).
//
// State lives in the `connectors` Postgres schema (see db/migrations), so it survives restarts.
import { createConnectorsDb } from './db';
import { createConnectorRoutes } from './http/routes';
import { pgConnectorsStore } from './store';
import { createConnectorTools } from './tools';

export type { ToolAccess } from './tools';
export { connectorToolAccess } from './tools';

// Single demo tenant for the POC: the one whose inbox the routes and page show.
export const CONNECTORS_DEMO_TENANT = 'demo-tenant';

const store = pgConnectorsStore(createConnectorsDb());

// Tools for agents. Each run must carry `tenantId` in its request context.
export const connectorTools = createConnectorTools(store);

// The connectors page and /connectors/* routes, for whichever server hosts them.
export const connectorRoutes = createConnectorRoutes(store, CONNECTORS_DEMO_TENANT);
