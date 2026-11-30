// The Postgres ToolCallLedger against the docker-compose database (`npm run test:db`; needs
// `npm run db:up`; runs in the separate mastra_spike_test database). Keys are unique per test, so nothing is dropped.
import { afterAll } from 'vitest';
import { createChatDb } from './postgres';
import { pgToolCallLedger } from './ledger';
import { ledgerContract } from './ledger.contract';

const db = createChatDb();
afterAll(() => db.destroy());

ledgerContract('Postgres', () => pgToolCallLedger(db));
