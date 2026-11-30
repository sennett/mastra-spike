// The in-memory ConnectorsStore, held to the same contract as the Postgres one (postgres.db.test.ts).
import { connectorsStoreContract } from './store.contract';
import { memoryConnectorsStore } from './in-memory';

connectorsStoreContract('in memory', memoryConnectorsStore);
