// The in-memory JobStore, held to the same contract as the Postgres one (store.db.test.ts).
import { memoryJobStore } from './store';
import { jobStoreContract } from './store.contract';

jobStoreContract('in memory', memoryJobStore);
