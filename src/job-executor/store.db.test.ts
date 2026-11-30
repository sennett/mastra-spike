// The Postgres JobStore against the docker-compose database (`npm run test:db`; needs
// `npm run db:up`; runs in the separate mastra_spike_test database). Each test uses its own tenant, so nothing is dropped.
import { afterAll } from 'vitest';
import { createJobExecutorDb } from './db';
import { pgJobStore } from './store';
import { jobStoreContract } from './store.contract';

const db = createJobExecutorDb();
afterAll(() => db.destroy());

jobStoreContract('Postgres', () => pgJobStore(db));
