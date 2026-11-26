// The Job Executor's own Mastra instance: its agents, its datastore and its observability, separate
// from the chat domain's. It has no server of its own for now: it runs in the chat server's process,
// and its routes and jobs page are mounted there (see index.ts).
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { DuckDBStore } from '@mastra/duckdb';
import { LibSQLStore } from '@mastra/libsql';
import { MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import { inboxTriageAgent } from './agents/inbox-triage-agent';
import { overlapAgent } from './agents/overlap-agent';

export const jobExecutorMastra = new Mastra({
  agents: { inboxTriageAgent, overlapAgent },
  // Relative paths resolve against the server's working directory (src/interface-multi-chat/public
  // under `npm run dev`).
  storage: new MastraCompositeStore({
    id: 'job-executor-storage',
    default: new LibSQLStore({ id: 'job-executor-libsql', url: 'file:./job-executor.db' }),
    domains: {
      observability: await new DuckDBStore({ path: './job-executor.duckdb' }).getStore('observability'),
    },
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'job-executor',
        exporters: [new MastraStorageExporter()],
        spanOutputProcessors: [new SensitiveDataFilter()],
      },
    },
  }),
});
