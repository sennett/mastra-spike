// The chat domain's Mastra instance, and the server entry (`mastra dev --dir src/interface-multi-chat`).
// It owns the chat agent and the chat datastore. It talks to the Job Executor only through that
// domain's interface (src/job-executor/index.ts), and hosts the Job Executor's routes and jobs page
// because, for now, both domains run in this one process.
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { DuckDBStore } from '@mastra/duckdb';
import { LibSQLStore } from '@mastra/libsql';
import { MastraPlatformExporter, MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import { jobExecutorRoutes } from '../job-executor';
import { agent } from './agents/chat-agent';
import { startScheduleTool, stopScheduleTool } from './tools/schedule-tools';

export const mastra = new Mastra({
  bundler: {
    externals: ['@duckdb/node-bindings'],
  },
  agents: { agent },
  tools: { startScheduleTool, stopScheduleTool },
  server: {
    apiRoutes: jobExecutorRoutes,
  },
  // Relative paths resolve against the server's working directory (src/interface-multi-chat/public
  // under `npm run dev`).
  storage: new MastraCompositeStore({
    id: 'chat-storage',
    default: new LibSQLStore({
      id: 'chat-libsql',
      url: process.env.TURSO_DATABASE_URL || 'file:./chat.db',
      authToken: process.env.TURSO_AUTH_TOKEN || undefined,
    }),
    domains: {
      observability: await new DuckDBStore({ path: './chat.duckdb' }).getStore('observability'),
    },
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: 'interface-multi-chat',
        exporters: [new MastraStorageExporter(), new MastraPlatformExporter()],
        spanOutputProcessors: [new SensitiveDataFilter()],
      },
    },
  }),
});
