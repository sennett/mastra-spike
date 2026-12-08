// The Job Executor's own tools, and the gate every tool a job runs goes through. Nothing here is
// specific to any kind of job.
//
// Tools find their job through the run's request context (its tenant, see src/auth, and `jobId`),
// which Mastra keeps with a durable run, so it is still there when a run is resumed or recovered
// after a restart.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { tenantIdFrom } from '../auth';
import type { JobId, JobRecord, TenantId } from './persistence';

// What the tools need from the executor.
export interface JobToolsHost {
  getJob(tenantId: TenantId, id: JobId): Promise<JobRecord | undefined>;
  recordCompletion(tenantId: TenantId, id: JobId, summary: string): Promise<void>;
}

// Interrupt payloads are validated loosely here; the executor knows their shapes.
const suspendSchema = z.object({ kind: z.string(), reason: z.string() }).passthrough();
const resumeSchema = z.object({ answer: z.string() });

export function jobFrom(ctx: any): { tenantId: TenantId; jobId: JobId } {
  const jobId = ctx?.requestContext?.get?.('jobId');
  if (!jobId) throw new Error('This tool can only run inside a job (no jobId in the request context).');
  return { tenantId: tenantIdFrom(ctx?.requestContext), jobId };
}

export function createJobTools(host: JobToolsHost) {
  const askClarification = createTool({
    id: 'ask_clarification',
    description:
      'Ask the user a question when you cannot decide on your own (for example when a tool says the user must decide). The job pauses until the user answers, and this tool returns the answer.',
    inputSchema: z.object({
      question: z.string().describe('A short question for the user.'),
      subject: z.string().optional().describe('What the question is about, e.g. an item id and title.'),
    }),
    suspendSchema,
    resumeSchema,
    execute: async ({ question, subject }, ctx) => {
      jobFrom(ctx);
      // Resumed with an answer: hand it to the model. (Resumed without one, e.g. after a pause that
      // caught this call, means the question was never answered: ask it.)
      const answer = ctx?.agent?.resumeData?.answer;
      if (answer) return { answer };
      return await ctx!.agent!.suspend({ kind: 'clarification', scope: subject ?? '', reason: question });
    },
  });

  const completeJob = createTool({
    id: 'complete_job',
    description:
      'Call once, when the whole task is done, with the summary for the user. The job completes when you then stop. Never call it before the work is finished.',
    inputSchema: z.object({ summary: z.string().describe('The final summary for the user.') }),
    execute: async ({ summary }, ctx) => {
      const { tenantId, jobId } = jobFrom(ctx);
      await host.recordCompletion(tenantId, jobId, summary);
      return { ok: true, note: 'Recorded. Stop now; do not call any more tools.' };
    },
  });

  return { ask_clarification: askClarification, complete_job: completeJob };
}

// Wraps a tool so it respects the job's state before doing anything:
//   - the job was cancelled -> throw, so the run stops without touching anything
//   - a pause was requested -> suspend with a 'paused' interrupt (resuming runs the call again)
// Works for any tool, including tools from other domains, which know nothing about jobs.
export function withJobGate(tool: any, host: JobToolsHost) {
  return createTool({
    id: tool.id,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    suspendSchema,
    resumeSchema,
    execute: async (input: any, ctx: any) => {
      const { tenantId, jobId } = jobFrom(ctx);
      const job = await host.getJob(tenantId, jobId);
      if (!job || job.state === 'Cancelled') throw new Error('This job was cancelled. Stop now.');
      if (job.pauseRequested && ctx?.agent?.resumeData === undefined) {
        return await ctx.agent.suspend({ kind: 'paused', reason: 'Paused by request from outside the job.' });
      }
      return tool.execute(input, ctx);
    },
  });
}

export function gateAll<T extends Record<string, any>>(tools: T, host: JobToolsHost): T {
  return Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, withJobGate(t, host)])) as T;
}
