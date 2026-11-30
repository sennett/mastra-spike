// The JobStore interface: where jobs, their runs and their events are kept. Two adapters implement it:
// Postgres for the app (postgres.ts; jobs survive restarts), in memory for unit tests (in-memory.ts).
// Both are held to the same contract (store.contract.ts).
//
// Every method is scoped to a tenant, except listActiveJobsForRecovery(), the one deliberate
// cross-tenant query (startup recovery).
//
// State changes go through transition(): one atomic, conditional write of the job, its run(s) and an
// event. It only applies if the job is still in one of the expected states, and returns null if not,
// so concurrent changes (a cancel racing a run ending, two resumes) can't overwrite each other.
import type { ToolAccess } from '../../connectors';

export type { ToolAccess };
export type JobId = string;
export type TenantId = string;

// The SQL CHECK constraints in ./migrations are copies of these, kept as a second guard.
export const JOB_STATES = ['Starting', 'Running', 'Paused', 'Completed', 'Failed', 'Cancelled'] as const;
export type JobState = (typeof JOB_STATES)[number];
// Starting: the executor is checking for overlapping jobs; no run yet.
export const ACTIVE_STATES: JobState[] = ['Starting', 'Running', 'Paused'];
export const FINAL_STATES: JobState[] = ['Completed', 'Failed', 'Cancelled'];
export const RUN_REASONS = ['start', 'continue'] as const;
export const RUN_STATUSES = ['running', 'suspended', 'finished', 'failed', 'cancelled'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface JobRecord {
  id: JobId;
  tenantId: TenantId;
  // Set by callers that may retry creating the same job (e.g. a replayed tool call); unique per tenant.
  idempotencyKey: string | null;
  // What the job is for; compared with other jobs' prompts to find overlaps.
  prompt: string;
  // How to do it (optional): given to the agent with the prompt, but not compared.
  instructions: string | null;
  state: JobState;
  // What the job is waiting on, when Paused (see Interruption in executor.ts).
  interrupt: any | null;
  // When a job held for an overlap is aborted if nobody has answered.
  holdUntil: string | null;
  pauseRequested: boolean;
  // What the job's tools read and write, for overlap detection.
  access: ToolAccess;
  // The Mastra run currently executing the job (see RunRecord).
  currentRunId: string | null;
  restartsWithoutToolCalls: number;
  // Set by the complete_job tool; the job completes when the run that set it ends.
  completionSummary: string | null;
  result: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

// A Mastra run that executed (part of) a job. A job has one run at a time; a new run starts when the
// previous one ended without completing the job. Resuming or recovering a run keeps its run id.
export interface RunRecord {
  runId: string;
  tenantId: TenantId;
  jobId: JobId;
  reason: (typeof RUN_REASONS)[number];
  status: RunStatus;
  recoveries: number;
  toolCalls: number;
  startedAt: string;
  endedAt: string | null;
}

export interface JobEvent {
  jobId: JobId;
  at: string;
  type: string;
  message: string;
  // Structured data for events that carry it, e.g. { question, answer } on a 'resumed' event.
  payload: any | null;
}

export type NewJob = Pick<JobRecord, 'id' | 'tenantId' | 'prompt' | 'state' | 'access'> &
  Partial<Pick<JobRecord, 'instructions' | 'idempotencyKey'>>;
export type JobPatch = Partial<
  Pick<
    JobRecord,
    'state' | 'interrupt' | 'holdUntil' | 'pauseRequested' | 'restartsWithoutToolCalls' | 'completionSummary' | 'result' | 'error' | 'completedAt'
  >
>;

export interface Transition {
  // Only applies if the job is in one of these states.
  from: readonly JobState[];
  patch?: JobPatch;
  // Starts a new run and makes it the job's current run.
  startRun?: { runId: string; reason: RunRecord['reason'] };
  // Sets a run's status (and ends it, for anything but running/suspended).
  runStatus?: { runId: string; status: RunStatus };
  event?: { type: string; message: string; payload?: unknown };
}

export interface JobStore {
  // Creates the job, or returns the existing one with the same (tenant, idempotency key).
  insertJob(job: NewJob): Promise<{ job: JobRecord; created: boolean }>;
  getJob(tenantId: TenantId, id: JobId): Promise<JobRecord | undefined>;
  // Newest first. `before` continues a previous page.
  listJobs(tenantId: TenantId, options?: { states?: readonly JobState[]; limit?: number; before?: { createdAt: string; id: JobId } }): Promise<JobRecord[]>;
  // The one cross-tenant query: every job that was active when the last process stopped.
  listActiveJobsForRecovery(): Promise<JobRecord[]>;
  // Atomic and conditional: returns the updated job, or null if it wasn't in a `from` state.
  transition(tenantId: TenantId, id: JobId, t: Transition): Promise<JobRecord | null>;

  incrementRun(tenantId: TenantId, runId: string, field: 'recoveries' | 'toolCalls'): Promise<void>;
  getRun(tenantId: TenantId, runId: string): Promise<RunRecord | undefined>;
  // Oldest first.
  listRuns(tenantId: TenantId, jobIds: JobId[]): Promise<RunRecord[]>;

  addEvent(tenantId: TenantId, jobId: JobId, type: string, message: string, payload?: unknown): Promise<void>;
  // Oldest first, for the given jobs.
  listEvents(tenantId: TenantId, jobIds: JobId[]): Promise<JobEvent[]>;
  // The tenant's latest interrupt events, newest first (the jobs page's feed).
  listInterruptEvents(tenantId: TenantId, limit: number): Promise<JobEvent[]>;
}

// A run in any other status has ended.
export const isFinalRunStatus = (s: RunStatus) => s !== 'running' && s !== 'suspended';
