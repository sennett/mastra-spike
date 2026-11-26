// The chat domain's Mastra instance, and the server entry (`mastra dev --dir src/interface-multi-chat`).
// It owns the chat agent and the chat's data. It uses the other domains only through their public
// interfaces, and hosts their routes and pages because, for now, everything runs in this process.
//
// Postgres schemas (one database, shared with the other domains):
//   interface_multi_chat              the tool-call ledger: ours, created by db/migrations (dbmate)
//   interface_multi_chat_mastra       Mastra's tables (threads, messages, run snapshots): created by @mastra/pg
//   interface_multi_chat_mastra_trace Mastra's traces: created by @mastra/pg
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { MastraPlatformExporter, MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import { PostgresStore } from '@mastra/pg';
import { connectorRoutes } from '../connectors';
import { jobExecutorRoutes } from '../job-executor';
import { createChatAgent } from './agents/chat-agent';
import { createChatDb, databaseUrl } from './db';
import { pgToolCallLedger } from './ledger';
import { createChatJobTools } from './tools/job-tools';
import { startScheduleTool, stopScheduleTool } from './tools/schedule-tools';

const connectionString = databaseUrl();

export const mastra = new Mastra({
  agents: { agent: createChatAgent(createChatJobTools(pgToolCallLedger(createChatDb()))) },
  tools: { startScheduleTool, stopScheduleTool },
  server: {
    apiRoutes: [...jobExecutorRoutes, ...connectorRoutes],
  },
  // On boot, re-drive chat turns a previous process left mid-run.
  recovery: { durableAgents: 'auto' },
  storage: new MastraCompositeStore({
    id: 'chat-storage',
    default: new PostgresStore({ id: 'interface-multi-chat-mastra', connectionString, schemaName: 'interface_multi_chat_mastra' }),
    domains: {
      observability: await new PostgresStore({
        id: 'interface-multi-chat-mastra-trace',
        connectionString,
        schemaName: 'interface_multi_chat_mastra_trace',
      }).getStore('observability'),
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
