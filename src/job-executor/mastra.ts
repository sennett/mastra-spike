// Composition root for the Job Executor: its job store, the executor, the job agent with its tools,
// and its own Mastra instance (separate from the chat domain's; schemas: see AGENTS.md). It has no
// server of its own for now: it runs in the chat server's process, which mounts its routes.
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import { PostgresStore } from '@mastra/pg';
import { connectorToolAccess, connectorTools } from '../connectors';
import { JOB_TOOL_ACCESS } from './access';
import { createJobAgent } from './agents/job-agent';
import { overlapAgent } from './agents/overlap-agent';
import { databaseUrl } from '../shared';
import { createJobExecutorDb } from './db';
import { JobExecutor } from './executor';
import { pgJobStore } from './store';
import { createJobTools, gateAll, type JobToolsHost } from './tools';

export const JOB_AGENT_ID = 'jobAgent';

export const jobExecutor = new JobExecutor({
  store: pgJobStore(createJobExecutorDb()),
  agentId: JOB_AGENT_ID,
  toolAccess: { ...JOB_TOOL_ACCESS, ...connectorToolAccess },
});

const host: JobToolsHost = {
  getJob: (tenantId, id) => jobExecutor.getJobRecord(tenantId, id),
  recordCompletion: (tenantId, id, summary) => jobExecutor.recordCompletion(tenantId, id, summary),
};

// Every tool a job can use, each behind the job gate (cancel and pause checks).
const jobAgentTools = gateAll({ ...createJobTools(host), ...connectorTools }, host);

const connectionString = databaseUrl();

export const jobExecutorMastra = new Mastra({
  agents: { [JOB_AGENT_ID]: createJobAgent(jobAgentTools), overlapAgent },
  storage: new MastraCompositeStore({
    id: 'job-executor-storage',
    default: new PostgresStore({ id: 'job-executor-mastra', connectionString, schemaName: 'job_executor_mastra' }),
    domains: {
      observability: await new PostgresStore({ id: 'job-executor-mastra-trace', connectionString, schemaName: 'job_executor_mastra_trace' }).getStore(
        'observability',
      ),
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
