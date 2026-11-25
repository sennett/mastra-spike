import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { gmail } from '../../jobs/connectors';
import { jobExecutor, publicJob } from '../../jobs/executor';

// Single demo tenant for the POC.
export const DEMO_TENANT = 'demo-tenant';
const JOBS_UI_URL = 'http://localhost:4111/jobs-ui';

// Chat agent -> Jobs Executor. Starts a job and returns within a few seconds; the job runs in the
// background. Before starting, the executor checks for active jobs with a similar goal on the same
// tools; if it finds one, the job comes back Paused and the chat agent must ask the user.
export const createJobTool = createTool({
  id: 'create_job',
  description:
    "Start a long-running background job that triages the user's Gmail inbox (archive or keep each email, saving summaries of kept emails to Google Drive). Returns a job id; the job runs in the background. If a similar job is already active, the new job is held and needsUserConfirmation is true.",
  inputSchema: z.object({
    prompt: z.string().describe('The scoped task for the job, agreed with the user, e.g. which emails to archive and which to keep.'),
  }),
  execute: async ({ prompt }) => {
    const total = gmail.listInbox(DEMO_TENANT).length;
    const jobId = await jobExecutor.createJob({ prompt, tenantId: DEMO_TENANT }, total);
    const job = jobExecutor.getJob(jobId)!;
    if (job.interrupt?.kind === 'overlap') {
      return {
        jobId,
        state: job.state,
        needsUserConfirmation: true,
        overlappingJobs: job.interrupt.overlaps.map(({ jobId, prompt, state, processed, total, conflicts, pendingQuestion, why }) => ({
          jobId,
          prompt,
          state,
          progress: `${processed}/${total}`,
          conflictsOn: conflicts,
          pendingQuestion,
          why,
        })),
        nextStep: [
          `Job ${jobId} has NOT started. Tell the user which job(s) it overlaps with and why, then offer three choices:`,
          `abort (don't start the new job; the active one carries on),`,
          `replace (cancel ALL the overlapping jobs listed, then start the new one; work they already did stays done, and any pendingQuestion they were waiting on is dropped),`,
          `run-both (start it alongside them; both will change the same data, listed in conflictsOn).`,
          `Then call resolve_job_overlap with their choice. Held jobs are aborted automatically after 10 minutes without an answer.`,
        ].join(' '),
        viewJobsAt: JOBS_UI_URL,
      };
    }
    return { jobId, state: job.state, emailsToProcess: total, viewJobsAt: JOBS_UI_URL };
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

// Chat agent -> Jobs Executor: pause a running job. Uses the interrupt path, so the job pauses
// at its next tool call and can be resumed from the jobs UI.
export const pauseJobTool = createTool({
  id: 'pause_job',
  description:
    'Pause a running background job. It pauses at its next step and keeps its progress; it can be resumed later from the jobs page.',
  inputSchema: z.object({ jobId: z.string().describe('The job id, e.g. job-1a2b3c4d.') }),
  execute: async ({ jobId }) => {
    const job = jobExecutor.getJob(jobId);
    if (!job) return { ok: false, error: `No job with id ${jobId}. Use list_jobs to find it.` };
    if (job.state !== 'Running') return { ok: false, error: `Job ${jobId} is ${job.state}, so it can't be paused.` };
    jobExecutor.pauseJob(jobId);
    return { ok: true, jobId, note: 'The job will pause at its next step.', viewJobsAt: JOBS_UI_URL };
  },
});

// Chat agent -> Jobs Executor: answer the overlap question for a job held by create_job.
export const resolveJobOverlapTool = createTool({
  id: 'resolve_job_overlap',
  description:
    "Apply the user's choice for a new job held because a similar job is already active: 'abort' drops the new job, 'replace' cancels the overlapping active jobs and starts the new one, 'run-both' starts the new one alongside them.",
  inputSchema: z.object({
    jobId: z.string().describe('The id of the NEW job that is being held.'),
    choice: z.enum(['abort', 'replace', 'run-both']),
  }),
  execute: async ({ jobId, choice }) => {
    try {
      const { cancelled, started } = jobExecutor.resolveOverlap(jobId, choice);
      return { ok: true, choice, cancelled, started, viewJobsAt: JOBS_UI_URL };
    } catch (e: any) {
      return { ok: false, error: `${e.message}. Use list_jobs to check job ids and states.` };
    }
  },
});

// Chat agent -> Jobs Executor: continue a paused job. Used to confirm an overlapping job, answer a
// clarification, or resume after a pause.
export const resumeJobTool = createTool({
  id: 'resume_job',
  description:
    "Continue a paused job. Use it to pass the user's answer to a job's clarification question, or to resume a paused job.",
  inputSchema: z.object({
    jobId: z.string().describe('The job id, e.g. job-1a2b3c4d.'),
    answer: z.string().optional().describe("The user's answer, only when the job asked a clarification question."),
  }),
  execute: async ({ jobId, answer }) => {
    try {
      jobExecutor.resumeJob(jobId, answer);
      return { ok: true, jobId, state: jobExecutor.getJob(jobId)!.state, viewJobsAt: JOBS_UI_URL };
    } catch (e: any) {
      return { ok: false, error: `${e.message}. Use list_jobs to check job ids and states.` };
    }
  },
});

// Chat agent -> Jobs Executor: cancel a job for good.
export const cancelJobTool = createTool({
  id: 'cancel_job',
  description:
    'Cancel a running or paused background job permanently. It stops immediately and cannot be resumed. Emails already processed stay as they are.',
  inputSchema: z.object({
    jobId: z.string().describe('The job id, e.g. job-1a2b3c4d.'),
    reason: z.string().optional().describe("Why the user cancelled it, in a few words."),
  }),
  execute: async ({ jobId, reason }) => {
    try {
      jobExecutor.cancelJob(jobId, reason ? `Cancelled by user: ${reason}` : 'Cancelled by user');
      const job = jobExecutor.getJob(jobId)!;
      return { ok: true, jobId, processedBeforeCancel: job.processed, total: job.total };
    } catch (e: any) {
      return { ok: false, error: `${e.message}. Use list_jobs to check job ids and states.` };
    }
  },
});
