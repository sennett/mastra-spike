import { pathToFileURL } from 'node:url';
import { Agent } from '@mastra/core/agent';
import { TaskSignalProvider } from '@mastra/core/signals';
import { askUserTool, webFetchTool } from '@mastra/core/tools';
import { LocalFilesystem, LocalSandbox, WORKSPACE_TOOLS, Workspace } from '@mastra/core/workspace';
import { Memory } from '@mastra/memory';
import { startScheduleTool, stopScheduleTool } from '../tools/schedule-tools';
import { createJobTool, listJobsTool } from '../tools/job-tools';

const workspacePath = 'workspace';

const workspace = new Workspace({
  id: 'agent-workspace',
  name: 'Agent Workspace',
  filesystem: new LocalFilesystem({
    basePath: workspacePath,
  }),
  sandbox: new LocalSandbox({
    workingDirectory: workspacePath,
  }),
  tools: {
    [WORKSPACE_TOOLS.FILESYSTEM.WRITE_FILE]: {
      requireReadBeforeWrite: true,
    },
    [WORKSPACE_TOOLS.FILESYSTEM.EDIT_FILE]: {
      requireReadBeforeWrite: true,
    },
    [WORKSPACE_TOOLS.FILESYSTEM.DELETE]: {
      requireApproval: true,
    },
  },
});

export const agent = new Agent({
  id: 'agent',
  name: 'Anthony Agent',
  description:
    'A general-purpose assistant that can research, manage tasks, work with local files, run approved commands, and create recurring schedules.',
  metadata: {
    suggestedPrompts: [
      "What's the weather in Austin this weekend?",
      "What's the SPCX stock price right now?",
      'Build a Japanese sakura festival landing page.',
    ],
  },
  instructions: `You are a friendly starter agent for exploring what Mastra can do. Help the user try useful capabilities, build small projects, answer current questions, and shape this harness into a starting point for future work.

Suggested prompts: Get the weather forecast for your city; Create a Japanese Sakura festival page; Tell me the SPCX stock price now, then every minute.

For long-running work on the user's Gmail inbox (triage, archiving, summarising), call create_job. If the user has already said what to archive and what to keep, call it straight away; only ask first if the scope is genuinely unclear. It returns immediately; tell the user the job id and that they can watch it at the viewJobsAt URL. Use list_jobs to report on jobs.

When the user greets you or does not have a specific task, invite them to try the suggested prompts.

Ask concise questions when something is unclear or a good question could surface a useful insight.

For local file changes, end with a plain-text URL using ${pathToFileURL(`${workspacePath}/`).href}; avoid Markdown links, localhost, /workspace, relative paths, and static-file servers.
`,
  model: 'groq/openai/gpt-oss-120b',
  defaultOptions: {
    maxSteps: 100,
    // Off: Groq strictly validates tool args and rejects the resume fields this adds to every tool schema.
    autoResumeSuspendedTools: false,
  },
  // Groq's free tier caps each model at 8,000 tokens per minute, and a single request over 8k is rejected.
  // Observational memory's observer prompt alone is ~4k tokens, so it can't fit; keep a short plain history instead.
  // Title generation is off to save an extra model call per message.
  memory: new Memory({
    options: {
      generateTitle: false,
      lastMessages: 6,
    },
  }),
  workspace,
  tools: {
    ask_user: askUserTool,
    start_schedule: startScheduleTool,
    stop_schedule: stopScheduleTool,
    web_fetch: webFetchTool,
    create_job: createJobTool,
    list_jobs: listJobsTool,
  },
  signals: [new TaskSignalProvider()],
});
