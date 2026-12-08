// The chat domain's Mastra instance, and the server entry (`mastra dev --dir src/interface-multi-chat`).
// It owns the chat agent and the chat's data (schemas: see AGENTS.md). It uses the other domains only
// through their public interfaces, and hosts their routes and pages because, for now, everything runs
// in this process.
//
// Every route, built-in (/api/*) or custom, is behind the auth domain's provider: a request needs a
// valid bearer token, and acts for the tenant the token names. Only the jobs and connectors pages
// (static HTML, no data) and Studio's shell are public; see src/auth.
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { MastraPlatformExporter, MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import { PostgresStore } from '@mastra/pg';
import { tenantAuthFromEnv } from '../auth';
import { createConnectorRoutes } from '../connectors';
import { createJobExecutorRoutes } from '../job-executor';
import { databaseUrl } from '../shared';
import { createChatAgent } from './agents/chat-agent';
import { createChatDb, pgToolCallLedger } from './persistence';
import { createChatJobTools } from './tools/job-tools';

const connectionString = databaseUrl();
// Where Mastra mounts its built-in routes. The auth provider needs it to tell them from ours.
const apiPrefix = '/api';

export const mastra = new Mastra({
  agents: { agent: createChatAgent(createChatJobTools(pgToolCallLedger(createChatDb()))) },
  server: {
    // Throws at startup if AUTH_JWT_SECRET isn't set.
    apiPrefix,
    auth: tenantAuthFromEnv({ apiPrefix }),
    apiRoutes: [...createJobExecutorRoutes(), ...createConnectorRoutes()],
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
