// The Job Executor's own tools (ask_clarification, complete_job) and the gate that wraps every tool a
// job runs. Called directly with a fake agent context; the job id comes from the request context.
import { createTool } from '@mastra/core/tools';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { tenantContextEntries } from '../auth';
import { memoryJobStore, type JobStore } from './persistence';
import { createJobTools, gateAll, type JobToolsHost } from './tools';

let store: JobStore;
let host: JobToolsHost & { recordCompletion: ReturnType<typeof vi.fn> };
let suspend: ReturnType<typeof vi.fn>;
const JOB = 'job-1';
const TENANT = 't';

const ctx = (extra: { resumeData?: unknown; jobId?: string | null } = {}) => ({
  requestContext: new Map<string, string>(extra.jobId === null ? [] : [['jobId', extra.jobId ?? JOB], ...tenantContextEntries(TENANT)]),
  agent: { toolCallId: 'call-1', suspend, resumeData: extra.resumeData },
});
// The payload of the first suspend() call (Mastra passes extra arguments after it).
const suspended = () => suspend.mock.calls[0]?.[0];
const exec = (tool: any, input: any, extra?: Parameters<typeof ctx>[0]) => tool.execute(input, ctx(extra)) as Promise<any>;

beforeEach(async () => {
  store = memoryJobStore();
  await store.insertJob({ id: JOB, tenantId: TENANT, prompt: 'p', state: 'Running', access: { reads: [], writes: [] } });
  host = { getJob: (tenantId, id) => store.getJob(tenantId, id), recordCompletion: vi.fn(async () => {}) };
  suspend = vi.fn(async () => {});
});

describe('ask_clarification', () => {
  it('suspends with a clarification interrupt', async () => {
    const { ask_clarification } = createJobTools(host);
    await exec(ask_clarification, { question: 'Keep item 7?', subject: 'item-7: "Re: the thing"' });
    expect(suspended()).toEqual({ kind: 'clarification', scope: 'item-7: "Re: the thing"', reason: 'Keep item 7?' });
  });

  it("returns the user's answer when resumed with one", async () => {
    const { ask_clarification } = createJobTools(host);
    expect(await exec(ask_clarification, { question: 'Keep?' }, { resumeData: { answer: 'Keep it' } })).toEqual({ answer: 'Keep it' });
    expect(suspend).not.toHaveBeenCalled();
  });

  it('asks again when resumed without an answer (e.g. a pause caught the call before it asked)', async () => {
    const { ask_clarification } = createJobTools(host);
    await exec(ask_clarification, { question: 'Keep?' }, { resumeData: { answer: '' } });
    expect(suspended()).toMatchObject({ kind: 'clarification' });
  });

  it('refuses to run outside a job', async () => {
    const { ask_clarification } = createJobTools(host);
    await expect(exec(ask_clarification, { question: 'Keep?' }, { jobId: null })).rejects.toThrow(/inside a job/);
  });
});

describe('complete_job', () => {
  it('records the summary for the job', async () => {
    const { complete_job } = createJobTools(host);
    const out = await exec(complete_job, { summary: 'All done.' });
    expect(host.recordCompletion).toHaveBeenCalledWith(TENANT, JOB, 'All done.');
    expect(out).toMatchObject({ ok: true });
  });
});

describe('the job gate (wraps every tool, including other domains’)', () => {
  const inner = vi.fn(async () => ({ ok: true }));
  const someTool = createTool({ id: 'write_store', description: 'Writes to the store.', inputSchema: z.object({ x: z.number() }), execute: inner });
  beforeEach(() => inner.mockClear());

  it('runs the tool for a running job', async () => {
    const { write_store } = gateAll({ write_store: someTool }, host);
    expect(await exec(write_store, { x: 1 })).toEqual({ ok: true });
    expect(inner).toHaveBeenCalledWith({ x: 1 }, expect.anything());
  });

  it('keeps the tool’s id, description and input schema', () => {
    const { write_store } = gateAll({ write_store: someTool }, host);
    expect(write_store.id).toBe('write_store');
    expect(write_store.description).toBe('Writes to the store.');
    expect(write_store.inputSchema).toBe(someTool.inputSchema);
  });

  it('stops a cancelled job before the tool does anything', async () => {
    await store.transition(TENANT, JOB, { from: ['Running'], patch: { state: 'Cancelled' } });
    const { write_store } = gateAll({ write_store: someTool }, host);
    await expect(exec(write_store, { x: 1 })).rejects.toThrow(/cancelled/);
    expect(inner).not.toHaveBeenCalled();
  });

  it('suspends with a pause when one was requested, without running the tool', async () => {
    await store.transition(TENANT, JOB, { from: ['Running'], patch: { pauseRequested: true } });
    const { write_store } = gateAll({ write_store: someTool }, host);
    await exec(write_store, { x: 1 });
    expect(suspended()).toMatchObject({ kind: 'paused' });
    expect(inner).not.toHaveBeenCalled();
  });

  it('runs the tool when the call is resumed after the pause', async () => {
    await store.transition(TENANT, JOB, { from: ['Running'], patch: { pauseRequested: true } });
    const { write_store } = gateAll({ write_store: someTool }, host);
    await exec(write_store, { x: 1 }, { resumeData: { answer: '' } });
    expect(inner).toHaveBeenCalled();
  });
});
