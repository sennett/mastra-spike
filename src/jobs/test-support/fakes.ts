// Test doubles for the Jobs Executor: a fake Mastra and fake agents whose runs the test ends
// explicitly. Nothing here knows about email; it models a generic job.

import { vi } from 'vitest';
import type { Mastra } from '@mastra/core/mastra';
import type { ToolAccess } from '../access';
import { JobExecutor, type JobExecutorOptions, type JobId } from '../executor';

// Lets pending promise callbacks (the executor's `drive()` loop) run to completion.
export async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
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

// One call to agent.generate() or agent.resumeGenerate(). The test decides how it ends.
export interface FakeRun {
  kind: 'generate' | 'resume';
  // generate: the messages; resume: the resume data ({ answer })
  input: any;
  options: any;
  signal: AbortSignal | undefined;
  // The run ends normally (finishReason 'stop').
  finish(out?: { text?: string; runId?: string }): Promise<void>;
  // A tool called suspend(payload): the run ends with finishReason 'suspended'.
  suspend(payload?: Record<string, unknown>, runId?: string): Promise<void>;
  // The run throws (model error, malformed tool call, abort...).
  fail(error?: Error): Promise<void>;
}

export function fakeJobAgent(toolNames: string[] = ['read_store', 'write_store']) {
  const runs: FakeRun[] = [];
  let counter = 0;
  const agent = {
    runs,
    lastRun: () => runs[runs.length - 1],
    // Called synchronously when a run starts, so tests can observe state at that moment.
    onStart: undefined as undefined | ((run: FakeRun) => void),
    listTools: vi.fn(async () => Object.fromEntries(toolNames.map((n) => [n, {}]))),
    generate: vi.fn(),
    resumeGenerate: vi.fn(),
  };
  const start = (kind: FakeRun['kind']) => (input: any, options: any) => {
    const d = deferred<any>();
    const defaultRunId = `run-${++counter}`;
    const run: FakeRun = {
      kind,
      input,
      options,
      signal: options?.abortSignal,
      finish: async (out = {}) => {
        d.resolve({ finishReason: 'stop', text: out.text ?? 'done', runId: out.runId ?? defaultRunId });
        await flush();
      },
      suspend: async (payload, runId) => {
        d.resolve({
          finishReason: 'suspended',
          runId: runId ?? defaultRunId,
          suspendPayload: payload ? { suspendPayload: payload } : undefined,
        });
        await flush();
      },
      fail: async (error = new Error('model error')) => {
        d.reject(error);
        await flush();
      },
    };
    runs.push(run);
    agent.onStart?.(run);
    return d.promise;
  };
  agent.generate.mockImplementation(start('generate'));
  agent.resumeGenerate.mockImplementation(start('resume'));
  return agent;
}
export type FakeJobAgent = ReturnType<typeof fakeJobAgent>;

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
    // The prompt the agent was given on its nth call.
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

// A fresh executor wired to fake agents.
export function setupExecutor(options: Partial<JobExecutorOptions> = {}) {
  const jobAgent = fakeJobAgent();
  const overlapAgent = fakeOverlapAgent();
  const executor = new JobExecutor({
    agentId: 'testJobAgent',
    overlapAgentId: 'testOverlapAgent',
    maxRestarts: 3,
    overlapHoldMs: 60_000,
    toolAccess: GENERIC_ACCESS,
    ...options,
  });
  executor.attach(fakeMastra({ testJobAgent: jobAgent, testOverlapAgent: overlapAgent }));

  const createJob = async (prompt = 'Tidy up the store', tenantId = TENANT) => {
    const id = await executor.createJob({ prompt, tenantId }, 10);
    return executor.getJob(id)!;
  };
  return { executor, jobAgent, overlapAgent, createJob };
}

// SEAM: the executor's only completion signal today is the work queue being drained
// (`queueDrained`, set by the inbox tools). Generic tests mark it here and nowhere else, so this
// is the one place to change when that becomes a generic "job progress" concept.
export function markWorkDone(executor: JobExecutor, id: JobId) {
  executor.getJob(id)!.queueDrained = true;
}
