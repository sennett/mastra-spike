// Tools for the inbox triage agent (inboxTriageAgent). They work through the inbox as a queue, so the agent never needs to
// remember earlier items: progress lives in the job record, not the model's context.
//
// Interrupts are tool suspensions. Each tool checks, in order:
//   1. pause requested from outside  -> suspend { kind: 'paused' }
//   2. connector token missing        -> suspend { kind: 'permission' }
// When the job is resumed, the same tool call runs again and re-checks, so resuming without
// granting the token simply suspends again.

import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { drive, gmail, latency, tokenStore, type ConnectorName } from './connectors';
import { jobExecutor, type InterruptPayload, type Job } from './executor';

const suspendSchema = z.object({
  kind: z.enum(['permission', 'clarification', 'paused']),
  reason: z.string(),
  tool: z.string().optional(),
  connector: z.enum(['gmail', 'drive']).optional(),
  scope: z.string().optional(),
});
const resumeSchema = z.object({ answer: z.string() });

type Suspend = (payload: InterruptPayload) => Promise<void>;

function jobFrom(ctx: any): { job: Job; suspend: Suspend; resumed: boolean; answer?: string } {
  const agent = ctx?.agent;
  const job = agent?.threadId ? jobExecutor.getJob(agent.threadId) : undefined;
  if (!job) throw new Error('This tool can only run inside a job (no job found for this thread).');
  return { job, suspend: agent.suspend, resumed: agent.resumeData !== undefined, answer: agent.resumeData?.answer };
}

// Returns a suspend promise if the tool must stop, otherwise null.
function checkGates(job: Job, suspend: Suspend, tool: string, connector: ConnectorName) {
  // Belt and braces: the run is aborted on cancel, but never touch connectors for a cancelled job.
  if (job.state === 'Cancelled') throw new Error('This job was cancelled. Stop now.');
  if (job.pauseRequested) {
    return suspend({ kind: 'paused', reason: 'Paused by request from outside the job.' });
  }
  if (!tokenStore.has(job.tenantId, connector)) {
    return suspend({
      kind: 'permission',
      tool,
      connector,
      reason: `${connector === 'gmail' ? 'Gmail' : 'Google Drive'} access is missing or was revoked. Connect it to continue.`,
    });
  }
  return null;
}

// Senders the user knows, and senders that are obviously bulk mail. Anything else needs a human decision.
const KNOWN_DOMAINS = ['acme-corp.example', 'family.example', 'friends.example', 'bank.example', 'cloudhost.example'];
const BULK_PREFIXES = ['news', 'deals', 'digest', 'no-reply', 'promo', 'newsletter', 'events'];

function needsUserDecision(from: string) {
  const [local, domain] = from.split('@');
  return !KNOWN_DOMAINS.includes(domain) && !BULK_PREFIXES.some((p) => local.startsWith(p));
}

export const nextEmailTool = createTool({
  id: 'next_email',
  description: 'Get the next unprocessed email from the Gmail inbox. Returns done: true when the inbox is finished.',
  inputSchema: z.object({}),
  suspendSchema,
  resumeSchema,
  execute: async (_input, ctx) => {
    const { job, suspend } = jobFrom(ctx);
    const gate = checkGates(job, suspend, 'next_email', 'gmail');
    if (gate) return await gate;

    await latency(job.tenantId);
    const next = gmail.listInbox(job.tenantId).find((e) => !job.processedIds.includes(e.id));
    if (!next) {
      job.queueDrained = true;
      // The model's context has been trimmed by ToolCallFilter, so it can't remember earlier
      // emails. Hand it the facts from the job record to summarise from.
      const done = job.processedIds.map((id) => gmail.get(job.tenantId, id)!).filter(Boolean);
      const archived = done.filter((e) => e.archived);
      const kept = done.filter((e) => !e.archived);
      return {
        done: true,
        processed: job.processed,
        archivedCount: archived.length,
        keptCount: kept.length,
        kept: kept.map((e) => `${e.subject} (${e.from})`),
        archived: archived.map((e) => e.subject),
        userDecisions: job.events
          .filter((e) => e.type === 'resumed' && e.message.startsWith('Resumed with answer'))
          .map((e) => e.message.replace('Resumed with answer: ', '')),
      };
    }
    return {
      done: false,
      email: { id: next.id, from: next.from, subject: next.subject, body: next.body, date: next.date },
      requiresUserDecision: needsUserDecision(next.from),
      remaining: gmail.listInbox(job.tenantId).filter((e) => !job.processedIds.includes(e.id)).length,
    };
  },
});

export const processEmailTool = createTool({
  id: 'process_email',
  description:
    "Record the decision for one email. action 'archive' archives it in Gmail. action 'keep' leaves it in the inbox and saves the one-line summary to the user's 'Inbox digest' document in Google Drive.",
  inputSchema: z.object({
    emailId: z.string(),
    action: z.enum(['archive', 'keep']),
    summary: z.string().describe('One short sentence summarising the email.'),
  }),
  suspendSchema,
  resumeSchema,
  execute: async ({ emailId, action, summary }, ctx) => {
    const { job, suspend } = jobFrom(ctx);
    const gate = checkGates(job, suspend, 'process_email', action === 'keep' ? 'drive' : 'gmail');
    if (gate) return await gate;

    const email = gmail.get(job.tenantId, emailId);
    if (!email) return { ok: false, error: `No email with id ${emailId}` };

    await latency(job.tenantId);
    // The sleep stands in for a slow API call; the job may have been cancelled meanwhile.
    if (job.state === 'Cancelled') throw new Error('This job was cancelled. Stop now.');
    if (action === 'archive') gmail.archive(job.tenantId, emailId);
    else drive.appendToDigest(job.tenantId, `${email.date} | ${email.from} | ${summary}`);

    jobExecutor.recordProcessed(job, emailId, `${action === 'archive' ? 'Archived' : 'Kept'} ${emailId} "${email.subject}"`);
    return { ok: true, processed: job.processed, total: job.total };
  },
});

export const askClarificationTool = createTool({
  id: 'ask_clarification',
  description:
    'Ask the user a question when you cannot decide on your own (for example requiresUserDecision is true). The job pauses until the user answers.',
  inputSchema: z.object({
    emailId: z.string().describe('The id of the email from next_email that needs a decision.'),
    question: z.string().describe('A short question for the user about this email.'),
  }),
  suspendSchema,
  resumeSchema,
  execute: async ({ emailId, question }, ctx) => {
    const { job, suspend, resumed, answer } = jobFrom(ctx);
    if (resumed && answer) return { emailId, answer };

    // Guard against the model inventing emails: clarifications must be about a real,
    // unprocessed email that actually needs a user decision.
    const email = gmail.get(job.tenantId, emailId);
    if (!email || email.archived || job.processedIds.includes(emailId)) {
      return { error: `Email ${emailId} is not an unprocessed inbox email. Call next_email to get the next one.` };
    }
    if (!needsUserDecision(email.from)) {
      return { error: `Email ${emailId} does not need a user decision. Decide using the task and call process_email.` };
    }
    return await suspend({
      kind: 'clarification',
      scope: `${email.id}: "${email.subject}" from ${email.from}`,
      reason: question,
    });
  },
});

export const jobTools = {
  next_email: nextEmailTool,
  process_email: processEmailTool,
  ask_clarification: askClarificationTool,
};
