// Generic job lifecycle: start, complete, restart, fail, pause, cancel. No email concepts here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markWorkDone, setupExecutor, TENANT } from './test-support/fakes';

const eventTypes = (job: { events: { type: string }[] }) => job.events.map((e) => e.type);

afterEach(() => {
  vi.useRealTimers();
});

describe('createJob', () => {
  it('starts the job agent once the overlap check passes', async () => {
    const { createJob, jobAgent } = setupExecutor();
    const job = await createJob('Tidy up the store');

    expect(job.state).toBe('Running');
    expect(jobAgent.generate).toHaveBeenCalledTimes(1);
    expect(eventTypes(job)).toEqual(['created', 'overlap-check']);
  });

  it('runs the agent in a memory thread of its own, with the task in the message', async () => {
    const { createJob, jobAgent } = setupExecutor();
    const job = await createJob('Tidy up the store');
    const run = jobAgent.lastRun();

    expect(run.options.memory).toEqual({ thread: job.id, resource: TENANT });
    expect(run.input[0].content).toContain('Tidy up the store');
    expect(run.input[0].content).toContain(job.id);
  });

  it('is in the Starting state while the overlap check runs', async () => {
    const { executor, createJob, overlapAgent } = setupExecutor();
    await createJob('First job');
    const release = overlapAgent.hold();

    const pending = executor.createJob({ prompt: 'Second job', tenantId: TENANT }, 10);
    await vi.waitFor(() => expect(executor.getJobs()).toHaveLength(2));
    expect(executor.getJobs().find((j) => j.prompt === 'Second job')!.state).toBe('Starting');

    release('{"overlaps":[]}');
    const id = await pending;
    expect(executor.getJob(id)!.state).toBe('Running');
  });
});

describe('completion', () => {
  it('completes when a run ends after the work is done', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();

    markWorkDone(executor, job.id);
    await jobAgent.lastRun().finish({ text: 'All tidy.' });

    expect(job.state).toBe('Completed');
    expect(job.result).toBe('All tidy.');
    expect(job.completedAt).not.toBeNull();
    expect(eventTypes(job)).toContain('completed');
  });

  it('does not trust the model: a run that ends before the work is done is continued', async () => {
    const { createJob, jobAgent } = setupExecutor();
    const job = await createJob();

    await jobAgent.lastRun().finish({ text: 'I am done (but I am not).' });

    expect(job.state).toBe('Running');
    expect(jobAgent.generate).toHaveBeenCalledTimes(2);
    expect(jobAgent.lastRun().input[0].content).toContain('Continue the task where it left off');
    expect(eventTypes(job)).toContain('restarted');
  });

  it('restarts a run that throws', async () => {
    const { createJob, jobAgent } = setupExecutor();
    const job = await createJob();

    await jobAgent.lastRun().fail(new Error('malformed tool call'));

    expect(job.state).toBe('Running');
    expect(jobAgent.generate).toHaveBeenCalledTimes(2);
    expect(job.events.at(-1)!.message).toContain('malformed tool call');
  });

  it('fails after maxRestarts runs in a row without progress', async () => {
    const { createJob, jobAgent } = setupExecutor({ maxRestarts: 3 });
    const job = await createJob();

    for (let i = 0; i < 4; i++) await jobAgent.lastRun().finish();

    expect(job.state).toBe('Failed');
    expect(job.error).toBeTruthy();
    expect(jobAgent.generate).toHaveBeenCalledTimes(4); // first run + 3 restarts
  });

  it('fails with the error message when the last allowed run throws', async () => {
    const { createJob, jobAgent } = setupExecutor({ maxRestarts: 1 });
    const job = await createJob();

    await jobAgent.lastRun().fail(new Error('boom 1'));
    await jobAgent.lastRun().fail(new Error('boom 2'));

    expect(job.state).toBe('Failed');
    expect(job.error).toBe('boom 2');
  });
});

describe('pauseJob', () => {
  it('flags a Running job to pause at its next tool call', async () => {
    const { executor, createJob } = setupExecutor();
    const job = await createJob();

    executor.pauseJob(job.id);

    expect(job.pauseRequested).toBe(true);
    expect(job.state).toBe('Running'); // the tool gate does the actual pausing
    expect(eventTypes(job)).toContain('pause-requested');
  });

  it('does nothing to a job that is not Running', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const paused = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'paused', reason: 'x' });
    const before = paused.events.length;

    executor.pauseJob(paused.id);

    expect(paused.pauseRequested).toBe(false);
    expect(paused.events).toHaveLength(before);
  });

  it('throws for an unknown job', () => {
    const { executor } = setupExecutor();
    expect(() => executor.pauseJob('job-nope')).toThrow(/Unknown job/);
  });
});

describe('cancelJob', () => {
  it('cancels a Running job and aborts its current run', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    const run = jobAgent.lastRun();

    executor.cancelJob(job.id, 'User changed their mind');

    expect(job.state).toBe('Cancelled');
    expect(job.completedAt).not.toBeNull();
    expect(run.signal?.aborted).toBe(true);
    expect(job.events.at(-1)).toMatchObject({ type: 'cancelled', message: 'User changed their mind' });
  });

  it('cancels a Paused job and clears its interrupt', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'item-1', reason: 'Keep it?' });

    executor.cancelJob(job.id);

    expect(job.state).toBe('Cancelled');
    expect(job.interrupt).toBeNull();
  });

  it.each(['Completed', 'Failed', 'Cancelled'] as const)('refuses to cancel a %s job', async (state) => {
    const { executor, createJob, jobAgent } = setupExecutor({ maxRestarts: 0 });
    const job = await createJob();
    if (state === 'Completed') {
      markWorkDone(executor, job.id);
      await jobAgent.lastRun().finish();
    } else if (state === 'Failed') {
      await jobAgent.lastRun().fail();
    } else {
      executor.cancelJob(job.id);
    }
    expect(job.state).toBe(state);

    expect(() => executor.cancelJob(job.id)).toThrow(`already ${state}`);
  });

  it('ignores a run that finishes after the job was cancelled', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    executor.cancelJob(job.id);

    markWorkDone(executor, job.id);
    await jobAgent.lastRun().finish({ text: 'late result' });

    expect(job.state).toBe('Cancelled');
    expect(job.result).toBeNull();
  });

  it('does not restart a run that fails because it was aborted', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    executor.cancelJob(job.id);

    await jobAgent.lastRun().fail(new Error('aborted'));

    expect(job.state).toBe('Cancelled');
    expect(jobAgent.generate).toHaveBeenCalledTimes(1);
  });

  it('gives every run its own abort signal, so cancel stops the current one', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    const first = jobAgent.lastRun();
    await first.finish(); // ends early -> restarted
    const second = jobAgent.lastRun();

    expect(second.signal).not.toBe(first.signal);
    executor.cancelJob(job.id);
    expect(second.signal?.aborted).toBe(true);
    expect(first.signal?.aborted).toBe(false);
  });
});

describe('resumeJob', () => {
  it('refuses a job that is not Paused', async () => {
    const { executor, createJob } = setupExecutor();
    const job = await createJob();
    expect(() => executor.resumeJob(job.id)).toThrow(/not paused/);
  });

  it('refuses a Cancelled job', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'paused', reason: 'x' });
    executor.cancelJob(job.id);

    expect(() => executor.resumeJob(job.id)).toThrow(/not paused/);
  });
});

describe('getJobs', () => {
  it('filters by tenant and lists the newest first', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { executor, createJob } = setupExecutor();
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
    const older = await createJob('a', 'tenant-a');
    vi.setSystemTime(new Date('2026-01-01T11:00:00Z'));
    const newer = await createJob('b', 'tenant-a');
    await createJob('c', 'tenant-b');

    expect(executor.getJobs('tenant-a').map((j) => j.id)).toEqual([newer.id, older.id]);
    expect(executor.getJobs()).toHaveLength(3);
  });
});
