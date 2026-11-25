import { Agent } from '@mastra/core/agent';
import { askUserTool, webFetchTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { cancelJobTool, createJobTool, listJobsTool, pauseJobTool, resolveJobOverlapTool, resumeJobTool } from '../tools/job-tools';

// The chat surface: scopes jobs with the user and hands them to the Jobs Executor.
//
// Kept deliberately small because Groq's free tier allows 8,000 tokens per minute per model,
// and every model call resends the instructions and all tool definitions. The template's
// workspace (file/shell tools), task tools and schedule tools were removed: with them, every
// call cost ~4,000 input tokens before the conversation started.
export const agent = new Agent({
  id: 'agent',
  name: 'Anthony Agent',
  description: 'Chat agent that scopes inbox jobs with the user and starts them on the Jobs Executor.',
  metadata: {
    suggestedPrompts: [
      'Triage my inbox: archive newsletters and promotions, keep the rest.',
      'How are my jobs doing?',
    ],
  },
  instructions: `You are a helpful assistant. For long-running work on the user's Gmail inbox (triage, archiving, summarising), call create_job. If the user has already said what to archive and what to keep, call it straight away; only ask first if the scope is genuinely unclear. Then tell the user the job id and the viewJobsAt URL. If create_job returns needsUserConfirmation, the job has not started because a similar job is already active: name the overlapping job(s), say why, and offer the three choices from nextStep (abort, replace, run-both) with their consequences. Do not call another tool until they answer; then call resolve_job_overlap with their choice. Use list_jobs to report on jobs. Use pause_job to pause a running job, resume_job to continue a paused one (pass answer if the job asked a question) and cancel_job to stop one permanently. If it's unclear which job the user means, call list_jobs and ask; if they clearly name it, or there is only one active job, act straight away. Keep replies short.`,
  model: 'groq/openai/gpt-oss-120b',
  defaultOptions: {
    maxSteps: 10,
    // Off: Groq strictly validates tool args and rejects the resume fields this adds to every tool schema.
    autoResumeSuspendedTools: false,
  },
  // Observational memory's observer prompt alone is ~4k tokens, so it can't fit in Groq's free tier;
  // keep a short plain history instead. Title generation is off to save a model call per message.
  memory: new Memory({
    options: {
      generateTitle: false,
      lastMessages: 6,
    },
  }),
  tools: {
    ask_user: askUserTool,
    web_fetch: webFetchTool,
    create_job: createJobTool,
    list_jobs: listJobsTool,
    pause_job: pauseJobTool,
    resolve_job_overlap: resolveJobOverlapTool,
    resume_job: resumeJobTool,
    cancel_job: cancelJobTool,
  },
});
