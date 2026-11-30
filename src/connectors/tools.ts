// Agent tools for the simulated Gmail and Google Drive. They know nothing about jobs: whoever runs
// them passes the tenant in the run's request context (`tenantId`).
//
// - A missing or revoked token suspends the tool with a `permission` interrupt. Resuming re-runs the
//   same call, which re-checks the token, so resuming without connecting just suspends again.
// - Every call sleeps (the simulated API latency). If the run is aborted meanwhile (e.g. its job was
//   cancelled), the tool stops before writing anything.
// - Writes are safe to repeat. A durable run recovered after a crash can run the same tool call
//   again, and the model may also repeat itself with a new tool call. So the key is built from the
//   effect, not the call: an email is kept at most once, and an email already handled is left alone.
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { needsUserDecision, type ConnectorName } from './fixtures';
import type { ConnectorsStore } from './persistence';

// What each tool reads and writes, for callers that need to know whether two runs could conflict.
export interface ToolAccess {
  reads: string[];
  writes: string[];
}
export const connectorToolAccess: Record<string, ToolAccess> = {
  next_email: { reads: ['gmail:inbox', 'drive:inbox-digest'], writes: [] },
  process_email: { reads: ['gmail:inbox'], writes: ['gmail:inbox', 'drive:inbox-digest'] },
};

const permissionSchema = z.object({
  kind: z.literal('permission'),
  reason: z.string(),
  tool: z.string(),
  connector: z.enum(['gmail', 'drive']),
});
const resumeSchema = z.object({ answer: z.string() });

function tenantFrom(ctx: any): string {
  const tenantId = ctx?.requestContext?.get?.('tenantId');
  if (!tenantId) throw new Error('No tenantId in the request context: connector tools must be run for a tenant.');
  return tenantId;
}

function permissionNeeded(tool: string, connector: ConnectorName) {
  return {
    kind: 'permission' as const,
    tool,
    connector,
    reason: `${connector === 'gmail' ? 'Gmail' : 'Google Drive'} access is missing or was revoked. Connect it to continue.`,
  };
}

async function sleepFor(store: ConnectorsStore, tenantId: string, signal?: AbortSignal) {
  const ms = await store.latencyMs(tenantId);
  if (ms > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
    });
  }
  if (signal?.aborted) throw new Error('The run was stopped. Stop now.');
}

// How to do an inbox-triage job with these tools. It lives next to the tools it describes, so a
// renamed tool or field can't drift from it. Callers pass it as a job's instructions.
export const INBOX_TRIAGE_INSTRUCTIONS = `How to do it:
1. Call next_email to get one email at a time.
2. If requiresUserDecision is true, call ask_clarification about that email (subject: its id and subject) and follow the answer.
3. Otherwise decide using the task above.
4. Call process_email with the email id, the action (archive or keep) and a one-sentence summary.
5. Repeat until next_email says done, then call complete_job with the summary: first line "Triaged N emails: A archived, K kept.", then "Kept:" with one bullet per line of keptDigest, then "Archived:" with one line describing what kinds of email were archived. Under 150 words.`;

export function createConnectorTools(store: ConnectorsStore) {
  const nextEmail = createTool({
    id: 'next_email',
    description:
      'Get the next email in the Gmail inbox that has not been handled yet (archived, or kept in the Inbox digest). Returns done: true, with a summary of the inbox, when every email has been handled.',
    inputSchema: z.object({}),
    suspendSchema: permissionSchema,
    resumeSchema,
    execute: async (_input, ctx) => {
      const tenantId = tenantFrom(ctx);
      if (!(await store.hasToken(tenantId, 'gmail'))) return await ctx!.agent!.suspend(permissionNeeded('next_email', 'gmail'));
      await sleepFor(store, tenantId, ctx?.abortSignal);

      const next = await store.nextUnhandled(tenantId);
      if (!next) {
        const { archivedCount, keptCount, digest } = await store.summary(tenantId);
        return {
          done: true,
          note: 'Every email has been handled: the task is finished. Finish the job now with your summary.',
          archivedCount,
          keptCount,
          keptDigest: digest,
        };
      }
      const { email, remaining } = next;
      return {
        done: false,
        email: { id: email.id, from: email.from, subject: email.subject, body: email.body, date: email.date },
        requiresUserDecision: needsUserDecision(email.from),
        remaining,
      };
    },
  });

  const processEmail = createTool({
    id: 'process_email',
    description:
      "Record the decision for one email. action 'archive' archives it in Gmail. action 'keep' leaves it in the inbox and saves a one-line summary to the user's 'Inbox digest' document in Google Drive.",
    inputSchema: z.object({
      emailId: z.string(),
      action: z.enum(['archive', 'keep']),
      summary: z.string().describe('One short sentence summarising the email.'),
    }),
    suspendSchema: permissionSchema,
    resumeSchema,
    execute: async ({ emailId, action, summary }, ctx) => {
      const tenantId = tenantFrom(ctx);
      const connector: ConnectorName = action === 'keep' ? 'drive' : 'gmail';
      if (!(await store.hasToken(tenantId, connector))) return await ctx!.agent!.suspend(permissionNeeded('process_email', connector));

      const email = await store.getEmail(tenantId, emailId);
      if (!email) return { ok: false, error: `No email with id ${emailId}` };
      if (email.archived || email.kept) {
        return { ok: true, alreadyHandled: true, emailId, note: 'This email was already handled. Call next_email for the next one.' };
      }

      await sleepFor(store, tenantId, ctx?.abortSignal);
      if (action === 'archive') {
        await store.archive(tenantId, emailId);
      } else {
        // One digest line per email, whatever the tool call: a repeat (recovery replay, or the model
        // asking again) adds nothing.
        await store.keep(tenantId, emailId, `${email.date} | ${email.from} | ${summary}`, `keep:${emailId}`);
      }
      return { ok: true, emailId, action, subject: email.subject };
    },
  });

  return { next_email: nextEmail, process_email: processEmail };
}
