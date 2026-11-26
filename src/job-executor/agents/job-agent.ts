import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { ToolCallFilter } from '@mastra/core/processors';
import { Memory } from '@mastra/memory';

// The Job Executor's one agent. It runs any job: what to do comes from the job's prompt, and what
// it can do comes from its tools (the executor's own, plus tools from other domains). One memory
// thread per job.
//
// Durable: each run's state is checkpointed in Postgres, so a run interrupted by a restart is
// recovered from its last step, and a suspended run can be resumed by another process.
//
// Kept small (short prompt, few tools) because Groq's free tier caps each request at ~8k tokens.
// It uses a different model from the chat agent so they draw on separate per-model token budgets.
export function createJobAgent(tools: Record<string, any>) {
  const agent = new Agent({
    id: 'jobAgent',
    name: 'Job Agent',
    description: 'Runs long-running background jobs for the Job Executor.',
    instructions: `You run a background job for a user. The task is in the first message.

- Work through the task with your tools, one call at a time. Do not write any text between tool calls.
- If a tool result says the user must decide (for example requiresUserDecision is true), call ask_clarification with a short question and follow the answer.
- When the whole task is done, call complete_job once with the summary for the user (the task may say what it should contain), then stop.
- Never call complete_job before the work is finished, and never stop without calling it.
- If you are told to continue, carry on where the work left off: your tools tell you what is still to do.`,
    model: [{ model: 'groq/qwen/qwen3.8-27b', maxRetries: 6 }],
    tools,
    // Drop old tool calls/results from each request so context stays small over long jobs. The
    // tools work from external state, so the model doesn't need to remember earlier items.
    inputProcessors: [new ToolCallFilter({ filterAfterToolSteps: 2 })],
    memory: new Memory({ options: { generateTitle: false, lastMessages: 4 } }),
  });

  return createDurableAgent({
    agent,
    // Checkpoint running runs at every step too (not just suspended ones), so a run interrupted by
    // a restart can be recovered. The Job Executor drives recovery itself (recoverJobs).
    shouldPersistSnapshot: ({ workflowStatus }: { workflowStatus: string }) =>
      ['pending', 'paused', 'suspended', 'running'].includes(workflowStatus),
  });
}
