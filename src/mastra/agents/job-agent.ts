import { Agent } from '@mastra/core/agent';
import { ToolCallFilter } from '@mastra/core/processors';
import { Memory } from '@mastra/memory';
import { jobTools } from '../../jobs/tools';

// The job executor's agent: runs one long job per thread, separate from the chat agent.
// Kept deliberately small (short prompt, three tools) because Groq's free tier caps each
// request at ~8k tokens. gpt-oss-20b would give it a separate per-model token budget from
// the chat agent, but it intermittently emits malformed tool names that Groq rejects, so
// this uses the same model as the chat agent.
export const jobAgent = new Agent({
  id: 'jobAgent',
  name: 'Job Agent',
  description: 'Runs long-running background jobs (inbox triage) for the Jobs Executor.',
  instructions: `You run background inbox-triage jobs. Work through the inbox one email at a time:

1. Call next_email.
2. If done is true, reply with a short final summary and stop.
3. If requiresUserDecision is true, call ask_clarification with that email's id and a short question, then follow the answer. Only ask about the email next_email just returned.
4. Otherwise decide using the task: archive newsletters, promotions and notifications; keep anything personal, work-related or needing action.
5. Call process_email with the email id, the action and a one-sentence summary.
6. Repeat from step 1.

Do not write any text between tool calls. Never skip an email. Never stop early unless next_email says done.`,
  model: [{ model: 'groq/openai/gpt-oss-120b', maxRetries: 6 }],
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
