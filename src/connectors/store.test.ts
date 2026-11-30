// The in-memory ConnectorsStore, held to the same contract as the Postgres one (store.db.test.ts).
import { connectorsStoreContract } from './store.contract';
import { memoryConnectorsStore } from './store';

connectorsStoreContract('in memory', memoryConnectorsStore);
