// The chat domain's Mastra instance, and the server entry (`mastra dev --dir src/interface-multi-chat`).
// It owns the chat agent and the chat's data (schemas: see AGENTS.md). It uses the other domains only
// through their public interfaces, and hosts their routes and pages because, for now, everything runs
// in this process. It also decides the tenant those routes serve.
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { MastraPlatformExporter, MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import { PostgresStore } from '@mastra/pg';
import { createConnectorRoutes } from '../connectors';
import { createJobExecutorRoutes } from '../job-executor';
import { databaseUrl } from '../shared';
import { createChatAgent } from './agents/chat-agent';
import { createChatDb } from './db';
import { pgToolCallLedger } from './ledger';
import { createChatJobTools } from './tools/job-tools';
import { startScheduleTool, stopScheduleTool } from './tools/schedule-tools';
import { DEMO_TENANT } from './tenant';

const connectionString = databaseUrl();

export const mastra = new Mastra({
  agents: { agent: createChatAgent(createChatJobTools(pgToolCallLedger(createChatDb()), DEMO_TENANT)) },
  tools: { startScheduleTool, stopScheduleTool },
  server: {
    apiRoutes: [...createJobExecutorRoutes(DEMO_TENANT), ...createConnectorRoutes(DEMO_TENANT)],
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
