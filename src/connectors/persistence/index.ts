// The connectors domain's persistence: the only module in this domain that the rest of it may import
// (enforced by `npm run lint:deps`). Everything that reads or writes the `connectors` schema lives in
// this folder: the store interface (istore.ts), its Postgres adapter (postgres.ts), its in-memory
// adapter for unit tests (in-memory.ts), and the dbmate migrations (migrations/).
export type { ConnectorsState, ConnectorsStore, EmailStatus, InboxSummary } from './istore';
export { memoryConnectorsStore } from './in-memory';
export { createConnectorsDb, pgConnectorsStore } from './postgres';
