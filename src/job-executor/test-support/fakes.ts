// Test doubles for the Job Executor: an in-memory job store, a fake Mastra, and a fake durable agent
// whose runs the test ends explicitly. Nothing here knows what a job does.
import { vi } from 'vitest';
import type { Mastra } from '@mastra/core/mastra';
import { JobExecutor, type JobExecutorOptions, type JobId } from '../executor';
import { memoryJobStore, type JobStore, type ToolAccess } from '../persistence';

// Lets pending promise callbacks (the executor's drive loop and its store writes) run to completion.
export async function flush() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// One call to stream(), resume() or recover(). The test decides how it ends.
export interface FakeRun {
  kind: 'stream' | 'resume' | 'recover';
  runId: string;
  input: any; // stream: the messages; resume: the resume data; recover: undefined
  options: any;
  signal: AbortSignal | undefined;
  // A tool call finished (counts as work done by the run).
  toolCall(): Promise<void>;
  // The run ends normally (finishReason 'stop').
  finish(text?: string): Promise<void>;
  // A tool called suspend(payload): the run ends with finishReason 'suspended'.
  suspend(payload?: Record<string, unknown>): Promise<void>;
  // The run fails (model error, rate limit...).
  fail(error?: Error): Promise<void>;
}

export function fakeDurableAgent(toolNames: string[] = ['read_store', 'write_store']) {
  const runs: FakeRun[] = [];
  const agent = {
    runs,
    lastRun: () => runs[runs.length - 1],
    // Called synchronously when a run starts, so tests can observe state at that moment.
    onStart: undefined as undefined | ((run: FakeRun) => void),
    // Runs Mastra has checkpointed as 'running' (what recovery can pick up).
    activeRunIds: [] as string[],
    listTools: vi.fn(async () => Object.fromEntries(toolNames.map((n) => [n, {}]))),
    listActiveRuns: vi.fn(async () => ({ runs: agent.activeRunIds.map((runId) => ({ runId })) })),
    abortRunStream: vi.fn(),
    stream: vi.fn(),
    resume: vi.fn(),
    recover: vi.fn(),
  };
  const start = (kind: FakeRun['kind'], runId: string, input: any, options: any) => {
    const finishReason = deferred<string>();
    const run: FakeRun = {
      kind,
      runId,
      input,
      options,
      signal: options?.abortSignal,
      toolCall: async () => {
        await options?.onChunk?.({ type: 'tool-result' });
        await flush();
      },
      finish: async () => {
        finishReason.resolve('stop');
        await flush();
      },
      suspend: async (payload) => {
        await options?.onSuspended?.({ suspendPayload: payload });
        finishReason.resolve('suspended');
        await flush();
      },
      fail: async (error = new Error('model error')) => {
        finishReason.reject(error);
        await flush();
      },
    };
    runs.push(run);
    agent.onStart?.(run);
    return Promise.resolve({ runId, output: { finishReason: finishReason.promise, text: finishReason.promise.then(() => '') } });
  };
  agent.stream.mockImplementation((messages: any, options: any) => start('stream', options.runId, messages, options));
  agent.resume.mockImplementation((runId: string, data: any, options: any) => start('resume', runId, data, options));
  agent.recover.mockImplementation((runId: string, options: any) => start('recover', runId, undefined, options));
  return agent;
}
export type FakeDurableAgent = ReturnType<typeof fakeDurableAgent>;

// The goal-comparison agent. Replies with canned text; by default "nothing overlaps".
export function fakeOverlapAgent() {
  const agent = {
    generate: vi.fn(async (_messages: any, _options?: any) => ({ text: '{"overlaps":[]}' })),
    reply(text: string) {
      agent.generate.mockImplementationOnce(async () => ({ text }));
    },
    replyOverlapping(...jobIds: JobId[]) {
      agent.reply(JSON.stringify({ overlaps: jobIds.map((jobId) => ({ jobId, why: 'Same goal' })) }));
    },
    failWith(error: Error) {
      agent.generate.mockImplementationOnce(async () => {
        throw error;
      });
    },
    // The next comparison stays pending until the test resolves it.
    hold() {
      const d = deferred<{ text: string }>();
      agent.generate.mockImplementationOnce(() => d.promise);
      return (text: string) => d.resolve({ text });
    },
    prompt: (n = 0) => String(agent.generate.mock.calls[n]?.[0]?.[0]?.content ?? ''),
  };
  return agent;
}
export type FakeOverlapAgent = ReturnType<typeof fakeOverlapAgent>;

export function fakeMastra(agents: Record<string, unknown>) {
  return {
    getAgent: (id: string) => {
      if (!(id in agents)) throw new Error(`fakeMastra: no agent ${id}`);
      return agents[id];
    },
  } as unknown as Mastra;
}

// Generic resources for generic jobs: a shared store and the user's attention.
export const GENERIC_ACCESS: Record<string, ToolAccess> = {
  read_store: { reads: ['store'], writes: [] },
  write_store: { reads: ['store'], writes: ['store'] },
  ask_user: { reads: [], writes: ['user:questions'] },
};

export const TENANT = 'tenant-1';

// A fresh executor wired to an in-memory store and fake agents.
export function setupExecutor(options: Partial<JobExecutorOptions> = {}, store: JobStore = memoryJobStore()) {
  const jobAgent = fakeDurableAgent();
  const overlapAgent = fakeOverlapAgent();
  const executor = new JobExecutor({
    store,
    agentId: 'testJobAgent',
    overlapAgentId: 'testOverlapAgent',
    maxRestarts: 3,
    overlapHoldMs: 60_000,
    recoveryRetryMs: 1_000,
    toolAccess: GENERIC_ACCESS,
    ...options,
  });
  executor.attach(fakeMastra({ testJobAgent: jobAgent, testOverlapAgent: overlapAgent }));

  const createJob = async (prompt = 'Tidy up the store', tenantId = TENANT) => {
    const id = await executor.createJob({ prompt, tenantId });
    await flush();
    return id;
  };
  // Shortcuts for the default tenant.
  const job = async (id: JobId, tenantId = TENANT) => (await store.getJob(tenantId, id))!;
  const events = (id: JobId) => store.listEvents(TENANT, [id]);
  const runs = (id: JobId) => store.listRuns(TENANT, [id]);
  const run = (runId: string) => store.getRun(TENANT, runId);
  return { executor, store, jobAgent, overlapAgent, createJob, job, events, runs, run };
}

// The agent's complete_job tool: records the summary; the job completes when its run ends.
export function completeJob(executor: JobExecutor, id: JobId, summary = 'All done.', tenantId = TENANT) {
  return executor.recordCompletion(tenantId, id, summary);
}
