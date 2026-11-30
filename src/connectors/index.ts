// The connectors domain's public interface: simulated external services (Gmail, Google Drive), their
// OAuth tokens, the agent tools that use them, and their HTTP routes. The only module other domains
// may import (enforced by `npm run lint:deps`).
//
// State lives in the `connectors` Postgres schema (see db/migrations), so it survives restarts.
import { createConnectorsDb } from './db';
import { createConnectorRoutes as routesFor } from './http/routes';
import { pgConnectorsStore } from './store';
import { createConnectorTools } from './tools';

// What a tool reads and writes, so callers can tell whether two runs could conflict. Owned here, since
// connectors declare it for their tools; other domains import it from this file.
export type { ToolAccess } from './tools';
export { connectorToolAccess, INBOX_TRIAGE_INSTRUCTIONS } from './tools';

const store = pgConnectorsStore(createConnectorsDb());

// Tools for agents. Each run must carry `tenantId` in its request context.
export const connectorTools = createConnectorTools(store);

// The connectors page and /connectors/* routes for one tenant, for whichever server hosts them.
export const createConnectorRoutes = (tenantId: string) => routesFor(store, tenantId);
