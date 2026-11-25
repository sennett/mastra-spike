import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { gmail } from '../../jobs/connectors';
import { jobExecutor, publicJob } from '../../jobs/executor';

// Single demo tenant for the POC.
export const DEMO_TENANT = 'demo-tenant';
const JOBS_UI_URL = 'http://localhost:4111/jobs-ui';

// Chat agent -> Jobs Executor. Starts a job and returns immediately; the job runs in the background.
export const createJobTool = createTool({
  id: 'create_job',
  description:
    "Start a long-running background job that triages the user's Gmail inbox (archive or keep each email, saving summaries of kept emails to Google Drive). Returns immediately with a job id; the job runs in the background.",
  inputSchema: z.object({
    prompt: z.string().describe('The scoped task for the job, agreed with the user, e.g. which emails to archive and which to keep.'),
  }),
  execute: async ({ prompt }) => {
    const total = gmail.listInbox(DEMO_TENANT).length;
    const jobId = jobExecutor.createJob({ prompt, tenantId: DEMO_TENANT }, total);
    return { jobId, emailsToProcess: total, viewJobsAt: JOBS_UI_URL };
  },
});

// Lets the chat agent answer "how are my jobs doing?".
export const listJobsTool = createTool({
  id: 'list_jobs',
  description: 'List background jobs with their state, progress and any interrupt waiting on the user.',
  inputSchema: z.object({}),
  execute: async () => ({
    jobs: jobExecutor.getJobs(DEMO_TENANT).map((j) => {
      const { events: _e, ...rest } = publicJob(j);
      return rest;
    }),
    viewJobsAt: JOBS_UI_URL,
  }),
});
