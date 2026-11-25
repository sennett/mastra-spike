import { Agent } from '@mastra/core/agent';

// Used by the Jobs Executor before a new job starts. Jobs are specced in free text, so "is this
// the same job as one already running?" can't be answered by comparing strings; this agent
// compares the goals. It has no tools and no memory: one short call per new job.
// It uses gpt-oss-20b so it draws on a different Groq per-minute token budget from both the
// chat agent and the job agent. (20b's tool-name glitches don't matter here: it calls no tools.)
export const overlapAgent = new Agent({
  id: 'overlapAgent',
  name: 'Job Overlap Checker',
  description: 'Decides whether a new job duplicates or conflicts with jobs that are already active.',
  instructions: `You check whether a new background job overlaps with jobs that are already active on the same data.
A job overlaps if it would redo, undo or fight over the same work: the same or a largely similar goal on the same data (for example both triage the inbox, even if worded differently or with slightly different rules).
Jobs that touch the same data for clearly different purposes do not overlap.
Reply with JSON only, no prose: {"overlaps":[{"jobId":"...","why":"one short sentence"}]} listing only the active jobs that overlap. If none overlap, reply {"overlaps":[]}.`,
  model: [{ model: 'groq/openai/gpt-oss-20b', maxRetries: 3 }],
});
