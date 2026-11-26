// Composition root for the Job Executor: its job store, the executor, the job agent with its tools,
// and its own Mastra instance (separate from the chat domain's).
//
// Postgres schemas (one database, shared with the other domains):
//   job_executor             jobs, runs, events: ours, created by db/migrations (dbmate)
//   job_executor_mastra      Mastra's tables (threads, messages, run snapshots): created by @mastra/pg
//   job_executor_mastra_trace Mastra's traces: created by @mastra/pg
//
// It has no server of its own for now: it runs in the chat server's process, and its routes and
// jobs page are mounted there (see index.ts).
import { Mastra } from '@mastra/core/mastra';
import { MastraCompositeStore } from '@mastra/core/storage';
import { MastraStorageExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import { PostgresStore } from '@mastra/pg';
import { connectorToolAccess, connectorTools } from '../connectors';
import { JOB_TOOL_ACCESS } from './access';
import { createJobAgent } from './agents/job-agent';
import { overlapAgent } from './agents/overlap-agent';
import { createJobExecutorDb, databaseUrl } from './db';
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
  getJob: (id) => jobExecutor.getJobRecord(id),
  recordCompletion: (id, summary) => jobExecutor.recordCompletion(id, summary),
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
