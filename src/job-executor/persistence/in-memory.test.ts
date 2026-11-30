// The in-memory JobStore, held to the same contract as the Postgres one (postgres.db.test.ts).
import { memoryJobStore } from './in-memory';
import { jobStoreContract } from './store.contract';

jobStoreContract('in memory', memoryJobStore);
