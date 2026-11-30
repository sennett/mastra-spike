// The in-memory ToolCallLedger, held to the same contract as the Postgres one (ledger.db.test.ts).
import { ledgerContract } from './ledger.contract';
import { memoryToolCallLedger } from './ledger';

ledgerContract('in memory', memoryToolCallLedger);
