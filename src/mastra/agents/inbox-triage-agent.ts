import { Agent } from '@mastra/core/agent';
import { ToolCallFilter } from '@mastra/core/processors';
import { Memory } from '@mastra/memory';
import { jobTools } from '../../jobs/tools';

// The Jobs Executor's agent for inbox-triage jobs: runs one long job per thread, separate from
// the chat agent. (Email-specific for now; to be decoupled from the generic job executor later.)
// Kept deliberately small (short prompt, three tools) because Groq's free tier caps each
// request at ~8k tokens. It uses a different model from the chat agent so the two draw on
// separate per-model token-per-minute budgets. (gpt-oss-20b was tried first but intermittently
// emitted malformed tool names that Groq rejects.)
export const inboxTriageAgent = new Agent({
  id: 'inboxTriageAgent',
  name: 'Inbox Triage Agent',
  description: 'Runs long-running background jobs (inbox triage) for the Jobs Executor.',
  instructions: `You run background inbox-triage jobs. Work through the inbox one email at a time:

1. Call next_email.
2. If done is true, the job is finished: reply with the final summary (format below) and stop.
3. If requiresUserDecision is true, call ask_clarification with that email's id and a short question, then follow the answer. Only ask about the email next_email just returned.
4. Otherwise decide using the task: archive newsletters, promotions and notifications; keep anything personal, work-related or needing action.
5. Call process_email with the email id, the action and a one-sentence summary.
6. Repeat from step 1.

Do not write any text between tool calls. Never skip an email. Never stop early unless next_email says done.

Final summary: use only the facts in the done result, not your memory of earlier emails. Format:
- First line: "Triaged N emails: A archived, K kept."
- "Kept:" then one bullet per kept email (subject and sender), grouping related ones if there are many.
- "Archived:" one line describing what kinds of email were archived.
- If userDecisions is not empty, "Your decisions:" then one bullet per answer.
Keep it under 150 words. No preamble.`,
  model: [{ model: 'groq/qwen/qwen3.8-27b', maxRetries: 6 }],
  tools: jobTools,
  // Drop old tool calls/results from each request so context stays small over hundreds of steps.
  // Progress lives in the job record, so the model doesn't need to see earlier emails.
  inputProcessors: [new ToolCallFilter({ filterAfterToolSteps: 2 })],
  memory: new Memory({
    options: {
      generateTitle: false,
      lastMessages: 4,
    },
  }),
});
