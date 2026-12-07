// The chat agent's tools for driving the Job Executor, through its public interface only.
//
// The chat agent is durable, so after a crash its run is recovered and a tool call can run again
// with the same toolCallId. Every side effect here goes through once() (the tool-call ledger), so a
// repeat returns the first call's result. create_job also passes an idempotency key to the Job
// Executor, which covers the gap once() can't: a crash while the call is still running.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
// Other domains: their public interfaces only.
import { tenantIdFrom } from '../../auth';
import { INBOX_TRIAGE_INSTRUCTIONS } from '../../connectors';
import * as jobExecutor from '../../job-executor';
import { OVERLAP_CHOICES, type OverlapChoice, type OverlapDetected } from '../../job-executor';
import { once, type ToolCallLedger } from '../persistence';

const JOBS_UI_URL = 'http://localhost:4111/jobs-ui';

const OVERLAP_CHOICE_DESCRIPTIONS: Record<OverlapChoice, string> = {
  abort: "Don't start the new job; the active job carries on.",
  replace: 'Cancel the overlapping job(s), then start the new one. Work they already did stays done; any question they were waiting on is dropped.',
  'run-both': 'Start the new job alongside them. Both will change the same data.',
};
const overlapChoice = z.enum(OVERLAP_CHOICES);

// Shaped like the built-in ask_user tool's payload (question, options, selectionMode), plus the held
// job's id so the resumed call knows which job to resolve.
const overlapQuestionSchema = z.object({
  jobId: z.string(),
  question: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string() })),
  selectionMode: z.literal('single_select'),
  overlappingJobs: z.array(z.any()),
});

const keyFor = (ctx: any, tool: string) => (ctx?.agent?.toolCallId ? `${tool}:${ctx.agent.toolCallId}` : undefined);
const errorResult = (e: any) => ({ ok: false, error: `${e?.message ?? e}. Use list_jobs to check job ids and states.` });

export function createChatJobTools(ledger: ToolCallLedger) {
  // Every call acts for the tenant of the chat turn that made it: the server's auth puts it in the
  // turn's request context, and the durable run keeps it there after a resume or recovery.
  const run = <T>(ctx: any, tool: string, fn: (tenantId: string) => Promise<T>) => {
    const tenantId = tenantIdFrom(ctx?.requestContext);
    return once(ledger, tenantId, keyFor(ctx, tool), tool, () => fn(tenantId));
  };

  // Chat agent -> Job Executor. Starts a job; it runs in the background. If the new job overlaps an
  // active one, the Job Executor holds it and this tool asks the user itself, by suspending with the
  // three choices, so the question doesn't depend on the model remembering to ask. Resuming the run
  // with { choice } applies the answer.
  const createJobTool = createTool({
    id: 'create_job',
    description:
      "Start a long-running background job that triages the user's Gmail inbox (archive or keep each email, saving summaries of kept emails to Google Drive). Returns a job id; the job runs in the background. If a similar job is already active, this tool asks the user what to do and returns the outcome.",
    inputSchema: z.object({
      prompt: z.string().describe('The scoped task for the job, agreed with the user, e.g. which emails to archive and which to keep.'),
    }),
    suspendSchema: overlapQuestionSchema,
    resumeSchema: z.object({ choice: overlapChoice }),
    execute: async ({ prompt }, context) => {
      const agent = context?.agent;
      const tenantId = tenantIdFrom(context?.requestContext);

      // Resumed with the user's answer to the overlap question: resolve the held job, don't create one.
      if (agent?.resumeData) {
        const jobId = agent.suspendPayload?.jobId;
        const choice = agent.resumeData.choice as OverlapChoice;
        if (!jobId) return { ok: false, error: 'The overlap question did not record which job was held. Use list_jobs.' };
        return run(context, `create_job:resume:${choice}`, async () => {
          try {
            const held = await jobExecutor.getJob(tenantId, jobId);
            const others = held?.interrupt?.kind === 'overlap' ? held.interrupt.overlaps.map((o) => o.jobId).join(', ') : 'The active job';
            const { cancelled, started } = await jobExecutor.resolveOverlap(tenantId, jobId, choice);
            // The model never saw the question or the answer (they went straight to the user), so say
            // plainly that the user has decided; otherwise it may ask the same question again.
            const outcome =
              choice === 'abort'
                ? `The new job ${jobId} was not started. ${others} carries on.`
                : choice === 'replace'
                  ? `${cancelled.join(', ') || 'The overlapping jobs'} ${cancelled.length ? 'cancelled' : '(already finished)'}; the new job ${jobId} has started.`
                  : `The new job ${jobId} has started, running alongside ${others}.`;
            return {
              ok: true,
              userAlreadyAnswered: true,
              userChoice: choice,
              outcome: `The user chose "${choice}". ${outcome} Do not ask them again; just tell them this.`,
              jobId,
              choice,
              cancelled,
              started,
              viewJobsAt: JOBS_UI_URL,
            };
          } catch (e: any) {
            return { ok: false, jobId, choice, error: `${e.message}. Use list_jobs to check job states.` };
          }
        });
      }

      // The ledger returns the first result of a replayed call. The idempotency key covers a replay
      // while the first call was still in progress (the ledger entry is still 'started'): the Job
      // Executor returns the job that call created instead of creating another.
      const { jobId } = await run(context, 'create_job', async () => {
        const job = await jobExecutor.createJob({
          tenantId,
          prompt,
          instructions: INBOX_TRIAGE_INSTRUCTIONS,
          idempotencyKey: keyFor(context, 'create_job'),
        });
        return { jobId: job.id };
      });
      const job = (await jobExecutor.getJob(tenantId, jobId))!;
      if (job.interrupt?.kind !== 'overlap' || job.state !== 'Paused') {
        return { jobId, state: job.state, viewJobsAt: JOBS_UI_URL };
      }

      const overlap: OverlapDetected = job.interrupt;
      const overlappingJobs = overlap.overlaps.map(({ jobId, prompt, state, conflicts, pendingQuestion, why }) => ({
        jobId,
        prompt,
        state,
        conflictsOn: conflicts,
        pendingQuestion,
        why,
      }));
      const list = overlappingJobs.map((o) => `${o.jobId} ("${o.prompt}", ${o.state})`).join(', ');
      const question = `A similar job is already active: ${list}. Your new job ${jobId} has not started. What should I do?`;
      const options = OVERLAP_CHOICES.map((label) => ({ label, description: OVERLAP_CHOICE_DESCRIPTIONS[label] }));

      if (agent?.suspend) {
        return await agent.suspend({ jobId, question, options, selectionMode: 'single_select', overlappingJobs });
      }
      // Called outside an agent run (nothing to suspend): hand the question back as data.
      return { jobId, state: job.state, needsUserConfirmation: true, question, options, overlappingJobs, viewJobsAt: JOBS_UI_URL };
    },
  });

  // Lets the chat agent answer "how are my jobs doing?": the latest jobs, without their events or runs.
  const listJobsTool = createTool({
    id: 'list_jobs',
    description: 'List the latest background jobs with their state, result, and any interrupt waiting on the user.',
    inputSchema: z.object({}),
    execute: async (_input, ctx) => ({ jobs: await jobExecutor.listJobs(tenantIdFrom(ctx?.requestContext), { limit: 20 }), viewJobsAt: JOBS_UI_URL }),
  });

  // Pause a running job. Uses the interrupt path: the job pauses at its next tool call.
  const pauseJobTool = createTool({
    id: 'pause_job',
    description:
      'Pause a running background job. It pauses at its next step and keeps its progress; it can be resumed later from the jobs page.',
    inputSchema: z.object({ jobId: z.string().describe('The job id, e.g. job-1a2b3c4d.') }),
    execute: async ({ jobId }, ctx) =>
      run(ctx, 'pause_job', async (tenantId) => {
        const job = await jobExecutor.getJob(tenantId, jobId);
        if (!job) return { ok: false, error: `No job with id ${jobId}. Use list_jobs to find it.` };
        if (job.state !== 'Running') return { ok: false, error: `Job ${jobId} is ${job.state}, so it can't be paused.` };
        await jobExecutor.pauseJob(tenantId, jobId);
        return { ok: true, jobId, note: 'The job will pause at its next step.', viewJobsAt: JOBS_UI_URL };
      }),
  });

  // Answer the overlap question for a held job, when create_job's own question wasn't answered.
  const resolveJobOverlapTool = createTool({
    id: 'resolve_job_overlap',
    description:
      "Apply the user's choice for a new job held because a similar job is already active, when create_job's own question was not answered (for example the user decides later): 'abort' drops the new job, 'replace' cancels the overlapping active jobs and starts the new one, 'run-both' starts the new one alongside them.",
    inputSchema: z.object({
      jobId: z.string().describe('The id of the NEW job that is being held.'),
      choice: overlapChoice,
    }),
    execute: async ({ jobId, choice }, ctx) =>
      run(ctx, 'resolve_job_overlap', async (tenantId) => {
        try {
          const { cancelled, started } = await jobExecutor.resolveOverlap(tenantId, jobId, choice);
          return { ok: true, choice, cancelled, started, viewJobsAt: JOBS_UI_URL };
        } catch (e) {
          return errorResult(e);
        }
      }),
  });

  // Continue a paused job: answer a clarification, or resume after a pause or permission fix.
  const resumeJobTool = createTool({
    id: 'resume_job',
    description: "Continue a paused job. Use it to pass the user's answer to a job's clarification question, or to resume a paused job.",
    inputSchema: z.object({
      jobId: z.string().describe('The job id, e.g. job-1a2b3c4d.'),
      answer: z.string().optional().describe("The user's answer, only when the job asked a clarification question."),
    }),
    execute: async ({ jobId, answer }, ctx) =>
      run(ctx, 'resume_job', async (tenantId) => {
        try {
          await jobExecutor.resumeJob(tenantId, jobId, answer);
          return { ok: true, jobId, state: (await jobExecutor.getJob(tenantId, jobId))!.state, viewJobsAt: JOBS_UI_URL };
        } catch (e) {
          return errorResult(e);
        }
      }),
  });

  // Cancel a job for good.
  const cancelJobTool = createTool({
    id: 'cancel_job',
    description:
      'Cancel a running or paused background job permanently. It stops immediately and cannot be resumed. Work it already did stays done.',
    inputSchema: z.object({
      jobId: z.string().describe('The job id, e.g. job-1a2b3c4d.'),
      reason: z.string().optional().describe('Why the user cancelled it, in a few words.'),
    }),
    execute: async ({ jobId, reason }, ctx) =>
      run(ctx, 'cancel_job', async (tenantId) => {
        try {
          await jobExecutor.cancelJob(tenantId, jobId, reason ? `Cancelled by user: ${reason}` : 'Cancelled by user');
          return { ok: true, jobId, state: 'Cancelled' };
        } catch (e) {
          return errorResult(e);
        }
      }),
  });

  return {
    create_job: createJobTool,
    list_jobs: listJobsTool,
    pause_job: pauseJobTool,
    resolve_job_overlap: resolveJobOverlapTool,
    resume_job: resumeJobTool,
    cancel_job: cancelJobTool,
  };
}
