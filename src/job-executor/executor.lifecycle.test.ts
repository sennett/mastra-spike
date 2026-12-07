// Generic job lifecycle: start, runs, completion, continuation, failure, pause, cancel. No knowledge
// of what a job does.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tenantIdFrom } from '../auth';
import { completeJob, flush, setupExecutor, TENANT } from './test-support/fakes';

const types = (events: { type: string }[]) => events.map((e) => e.type);

afterEach(() => {
  vi.useRealTimers();
});

describe('createJob', () => {
  it('starts a run once the overlap check passes, and links the job to it', async () => {
    const { createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob('Tidy up the store');

    expect((await job(id)).state).toBe('Running');
    expect(jobAgent.stream).toHaveBeenCalledTimes(1);
    const run = jobAgent.lastRun();
    // The executor chooses the run id and records it before the run starts.
    expect((await job(id)).currentRunId).toBe(run.runId);
    expect(await store.listRuns(TENANT, [id])).toEqual([expect.objectContaining({ runId: run.runId, reason: 'start', status: 'running' })]);
    expect(types(await store.listEvents(TENANT, [id]))).toEqual(['created', 'overlap-check']);
  });

  it('runs in a memory thread of its own, with the job and tenant in the request context', async () => {
    const { createJob, jobAgent } = setupExecutor();
    const id = await createJob('Tidy up the store');
    const { options, input } = jobAgent.lastRun();

    expect(options.memory).toEqual({ thread: id, resource: TENANT });
    expect(options.requestContext.get('jobId')).toBe(id);
    expect(tenantIdFrom(options.requestContext)).toBe(TENANT);
    expect(input[0].content).toContain('Tidy up the store');
  });

  it('gives the agent the instructions with the task, when there are any', async () => {
    const { executor, jobAgent } = setupExecutor();
    await executor.createJob({ prompt: 'Tidy up the store', tenantId: TENANT, instructions: 'Use write_store for each item.' });
    expect(jobAgent.lastRun().input[0].content).toMatch(/Tidy up the store\s+Use write_store for each item\./);
  });

  it('is in the Starting state while the overlap check runs', async () => {
    const { executor, createJob, overlapAgent, store } = setupExecutor();
    await createJob('First job');
    const release = overlapAgent.hold();

    const pending = executor.createJob({ prompt: 'Second job', tenantId: TENANT });
    await vi.waitFor(async () => expect(await store.listJobs(TENANT)).toHaveLength(2));
    expect((await store.listJobs(TENANT)).find((j) => j.prompt === 'Second job')!.state).toBe('Starting');

    release('{"overlaps":[]}');
    expect((await store.getJob(TENANT, await pending))!.state).toBe('Running');
  });
});

describe('completion', () => {
  it('completes when a run ends after the agent called complete_job, with its summary as the result', async () => {
    const { executor, createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();

    await completeJob(executor, id, 'All tidy.');
    await jobAgent.lastRun().finish();

    expect(await job(id)).toMatchObject({ state: 'Completed', result: 'All tidy.' });
    expect((await job(id)).completedAt).not.toBeNull();
    expect((await store.listRuns(TENANT, [id]))[0].status).toBe('finished');
  });

  it("adds the user's answers to clarifications to the result", async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'item-7', reason: 'Keep item 7?' });
    await executor.resumeJob(TENANT, id, 'Keep it');
    await flush();

    await completeJob(executor, id, 'Done.');
    await jobAgent.lastRun().finish();

    expect((await job(id)).result).toBe('Done.\n\nYour answers during the job:\n- Keep it');
  });

  it('does not trust the model: a run that ends without complete_job is followed by a new run', async () => {
    const { createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();
    const first = jobAgent.lastRun();

    await first.toolCall();
    await first.finish('I am done (but I did not say so).');

    expect((await job(id)).state).toBe('Running');
    expect(jobAgent.stream).toHaveBeenCalledTimes(2);
    const second = jobAgent.lastRun();
    expect(second.runId).not.toBe(first.runId);
    expect(second.input[0].content).toContain('Continue the task where it left off');
    expect((await job(id)).currentRunId).toBe(second.runId);
    expect((await store.listRuns(TENANT, [id])).map((r) => [r.reason, r.status])).toEqual([
      ['start', 'finished'],
      ['continue', 'running'],
    ]);
  });

  it("tells a continuation run the answers the user already gave, so it doesn't ask again", async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'item-7', reason: 'Keep item 7?' });
    await executor.resumeJob(TENANT, id, 'Keep it');
    await flush();

    await jobAgent.lastRun().fail(new Error('rate limited')); // the resumed run dies; a new run continues

    const message = jobAgent.lastRun().input[0].content;
    expect(message).toContain('Continue the task');
    expect(message).toMatch(/already answered[\s\S]*Keep item 7\?[\s\S]*Keep it/);
  });

  it('starts a new run after one fails', async () => {
    const { createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();

    await jobAgent.lastRun().fail(new Error('malformed tool call'));

    expect((await job(id)).state).toBe('Running');
    expect((await store.listRuns(TENANT, [id])).map((r) => r.status)).toEqual(['failed', 'running']);
    expect((await store.listEvents(TENANT, [id])).at(-1)!.message).toContain('malformed tool call');
  });

  it('keeps going as long as runs do work, however many it takes', async () => {
    const { createJob, job, jobAgent } = setupExecutor({ maxRestarts: 1 });
    const id = await createJob();

    for (let i = 0; i < 5; i++) {
      await jobAgent.lastRun().toolCall();
      await jobAgent.lastRun().finish();
    }

    expect((await job(id)).state).toBe('Running');
    expect(jobAgent.stream).toHaveBeenCalledTimes(6);
  });

  it('fails after maxRestarts runs in a row that did no work', async () => {
    const { createJob, job, jobAgent } = setupExecutor({ maxRestarts: 3 });
    const id = await createJob();

    for (let i = 0; i < 4; i++) await jobAgent.lastRun().finish();

    expect((await job(id)).state).toBe('Failed');
    expect((await job(id)).error).toBeTruthy();
    expect(jobAgent.stream).toHaveBeenCalledTimes(4); // first run + 3 continuations
  });

  it('fails with the error message when the last allowed run throws', async () => {
    const { createJob, job, jobAgent } = setupExecutor({ maxRestarts: 1 });
    const id = await createJob();

    await jobAgent.lastRun().fail(new Error('boom 1'));
    await jobAgent.lastRun().fail(new Error('boom 2'));

    expect(await job(id)).toMatchObject({ state: 'Failed', error: 'boom 2' });
  });
});

describe('pauseJob', () => {
  it('flags a Running job to pause at its next tool call', async () => {
    const { executor, createJob, job, store } = setupExecutor();
    const id = await createJob();

    await executor.pauseJob(TENANT, id);

    expect(await job(id)).toMatchObject({ pauseRequested: true, state: 'Running' }); // the tool gate pauses it
    expect(types(await store.listEvents(TENANT, [id]))).toContain('pause-requested');
  });

  it('does nothing to a job that is not Running', async () => {
    const { executor, createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'paused', reason: 'x' });
    const before = (await store.listEvents(TENANT, [id])).length;

    await executor.pauseJob(TENANT, id);

    expect((await job(id)).pauseRequested).toBe(false);
    expect(await store.listEvents(TENANT, [id])).toHaveLength(before);
  });

  it('throws for an unknown job', async () => {
    const { executor } = setupExecutor();
    await expect(executor.pauseJob(TENANT, 'job-nope')).rejects.toThrow(/Unknown job/);
  });
});

describe('cancelJob', () => {
  it('cancels a Running job and stops its current run', async () => {
    const { executor, createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();
    const run = jobAgent.lastRun();

    await executor.cancelJob(TENANT, id, 'User changed their mind');

    expect((await job(id)).state).toBe('Cancelled');
    expect((await job(id)).completedAt).not.toBeNull();
    expect(run.signal?.aborted).toBe(true);
    expect(jobAgent.abortRunStream).toHaveBeenCalledWith(run.runId);
    expect((await store.getRun(TENANT, run.runId))!.status).toBe('cancelled');
    expect((await store.listEvents(TENANT, [id])).at(-1)).toMatchObject({ type: 'cancelled', message: 'User changed their mind' });
  });

  it('cancels a Paused job and clears its interrupt', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'item-1', reason: 'Keep it?' });

    await executor.cancelJob(TENANT, id);

    expect(await job(id)).toMatchObject({ state: 'Cancelled', interrupt: null });
  });

  it.each(['Completed', 'Failed', 'Cancelled'] as const)('refuses to cancel a %s job', async (state) => {
    const { executor, createJob, job, jobAgent } = setupExecutor({ maxRestarts: 0 });
    const id = await createJob();
    if (state === 'Completed') {
      await completeJob(executor, id);
      await jobAgent.lastRun().finish();
    } else if (state === 'Failed') {
      await jobAgent.lastRun().fail();
    } else {
      await executor.cancelJob(TENANT, id);
    }
    expect((await job(id)).state).toBe(state);

    await expect(executor.cancelJob(TENANT, id)).rejects.toThrow(`already ${state}`);
  });

  it('ignores a run that finishes or fails after the job was cancelled: no completion, no new run', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();
    await executor.cancelJob(TENANT, id);

    await completeJob(executor, id);
    await jobAgent.lastRun().finish();

    expect(await job(id)).toMatchObject({ state: 'Cancelled', result: null });
    expect(jobAgent.stream).toHaveBeenCalledTimes(1);
  });

  it('gives every run its own abort signal, so cancel stops the current one', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const id = await createJob();
    const first = jobAgent.lastRun();
    await first.toolCall();
    await first.finish(); // ended without completing -> continued
    const second = jobAgent.lastRun();

    expect(second.signal).not.toBe(first.signal);
    await executor.cancelJob(TENANT, id);
    expect(second.signal?.aborted).toBe(true);
    expect(first.signal?.aborted).toBe(false);
  });
});

describe('resumeJob', () => {
  it('refuses a job that is not Paused', async () => {
    const { executor, createJob } = setupExecutor();
    const id = await createJob();
    await expect(executor.resumeJob(TENANT, id)).rejects.toThrow(/not paused/);
  });

  it('refuses a Cancelled job', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'paused', reason: 'x' });
    await executor.cancelJob(TENANT, id);

    await expect(executor.resumeJob(TENANT, id)).rejects.toThrow(/not paused/);
  });
});

describe('listJobs and getJob', () => {
  it("lists a tenant's jobs, newest first, a page at a time, without other tenants'", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { executor, createJob } = setupExecutor();
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
    const older = await createJob('a', 'tenant-a');
    vi.setSystemTime(new Date('2026-01-01T11:00:00Z'));
    const newer = await createJob('b', 'tenant-a');
    await createJob('c', 'tenant-b');

    expect((await executor.listJobs('tenant-a')).map((j) => j.id)).toEqual([newer, older]);
    const [first] = await executor.listJobs('tenant-a', { limit: 1 });
    expect(first.id).toBe(newer);
    expect((await executor.listJobs('tenant-a', { before: { createdAt: first.createdAt, id: first.id } })).map((j) => j.id)).toEqual([older]);
    // List rows are summaries: no events or runs.
    expect(first).not.toHaveProperty('events');
  });

  it('gives one job in detail, with its events and runs, and only to its own tenant', async () => {
    const { executor, createJob } = setupExecutor();
    const id = await createJob('a', 'tenant-a');

    const detail = (await executor.getJob('tenant-a', id))!;
    expect(detail.runs).toHaveLength(1);
    expect(detail.events.length).toBeGreaterThan(0);
    expect(await executor.getJob('tenant-b', id)).toBeUndefined();
  });

  it('gives several jobs in detail at once', async () => {
    const { executor, createJob } = setupExecutor();
    await createJob('a', 'tenant-a');
    await createJob('b', 'tenant-a');
    const details = await executor.getJobDetails('tenant-a', await executor.listJobs('tenant-a'));
    expect(details.map((d) => d.runs.length)).toEqual([1, 1]);
  });
});
