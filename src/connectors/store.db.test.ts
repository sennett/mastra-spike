// The Postgres ConnectorsStore against the docker-compose database (`npm run test:db`; needs
// `npm run db:up`; runs in the separate mastra_spike_test database). Each test uses its own tenant, so nothing is dropped.
import { afterAll } from 'vitest';
import { createConnectorsDb } from './db';
import { pgConnectorsStore } from './store';
import { connectorsStoreContract } from './store.contract';

const db = createConnectorsDb();
afterAll(() => db.destroy());

connectorsStoreContract('Postgres', () => pgConnectorsStore(db));
