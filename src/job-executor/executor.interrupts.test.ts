// Generic interrupts: a tool suspends the run (permission, clarification, external pause), the job
// becomes Paused, listeners are told, and resumeJob continues the same run (same run id).
import { describe, expect, it, vi } from 'vitest';
import type { Interruption } from './executor';
import { completeJob, flush, setupExecutor, TENANT } from './test-support/fakes';

const permission = { kind: 'permission', tool: 'write_store', connector: 'store', reason: 'Store access is missing.' };
const clarification = { kind: 'clarification', scope: 'item-7', reason: 'Keep or discard item 7?' };

describe('a run that suspends', () => {
  it('pauses the job with the interrupt, marks the run suspended, and logs it', async () => {
    const { createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();
    const run = jobAgent.lastRun();

    await run.suspend(permission);

    expect(await job(id)).toMatchObject({ state: 'Paused', interrupt: { ...permission, jobId: id }, currentRunId: run.runId });
    expect((await store.getRun(TENANT, run.runId))!.status).toBe('suspended');
    expect((await store.listEvents(TENANT, [id])).at(-1)).toMatchObject({ type: 'interrupt', message: `permission: ${permission.reason}` });
  });

  it('treats a suspension without a payload as a pause', async () => {
    const { createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();

    await jobAgent.lastRun().suspend(undefined);

    expect(await job(id)).toMatchObject({ state: 'Paused', interrupt: { kind: 'paused', jobId: id } });
  });

  it('does not start a new run', async () => {
    const { createJob, jobAgent } = setupExecutor();
    await createJob();
    await jobAgent.lastRun().suspend(clarification);
    expect(jobAgent.stream).toHaveBeenCalledTimes(1);
  });
});

describe('interrupt listeners', () => {
  it('notifies every listener with the interrupt', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const a = vi.fn();
    const b = vi.fn();
    executor.registerInterruptListener(a);
    executor.registerInterruptListener(b);
    const id = await createJob();

    await jobAgent.lastRun().suspend(clarification);

    const expected = { ...clarification, jobId: id } as Interruption;
    expect(a).toHaveBeenCalledWith(expected);
    expect(b).toHaveBeenCalledWith(expected);
  });

  it('keeps going when a listener throws', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const good = vi.fn();
    executor.registerInterruptListener(() => {
      throw new Error('listener broke');
    });
    executor.registerInterruptListener(good);
    const id = await createJob();

    await jobAgent.lastRun().suspend(permission);

    expect(good).toHaveBeenCalled();
    expect((await job(id)).state).toBe('Paused');
  });

  it('stops notifying a listener once it is unregistered', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const listener = vi.fn();
    executor.registerInterruptListener(listener)();
    await createJob();

    await jobAgent.lastRun().suspend(permission);

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('external pause', () => {
  it('pauses through the interrupt path and resumes the same run', async () => {
    const { executor, createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();
    const run = jobAgent.lastRun();

    await executor.pauseJob(TENANT, id);
    // The next tool call sees pauseRequested and suspends with a 'paused' interrupt.
    await run.suspend({ kind: 'paused', reason: 'Paused by request.' });
    expect((await job(id)).state).toBe('Paused');

    await executor.resumeJob(TENANT, id);
    await flush();

    expect(await job(id)).toMatchObject({ state: 'Running', pauseRequested: false, interrupt: null, currentRunId: run.runId });
    expect((await store.getRun(TENANT, run.runId))!.status).toBe('running');
    expect(jobAgent.resume).toHaveBeenCalledWith(run.runId, { answer: '' }, expect.objectContaining({ memory: { thread: id, resource: 'tenant-1' } }));
    expect(jobAgent.lastRun().options.requestContext.get('jobId')).toBe(id);
    expect((await store.listEvents(TENANT, [id])).at(-1)).toMatchObject({ type: 'resumed', message: 'Resumed after paused' });
  });
});

describe('internal interrupts', () => {
  it('can suspend again after resuming (e.g. permission still missing)', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend(permission);

    await executor.resumeJob(TENANT, id);
    await flush();
    await jobAgent.lastRun().suspend(permission);

    expect(await job(id)).toMatchObject({ state: 'Paused', interrupt: { kind: 'permission' } });
  });

  it('keeps one run across interrupts: every resume continues the same run id', async () => {
    const { executor, createJob, store, jobAgent } = setupExecutor();
    const id = await createJob();
    const runId = jobAgent.lastRun().runId;
    await jobAgent.lastRun().suspend(permission);
    await executor.resumeJob(TENANT, id);
    await flush();
    await jobAgent.lastRun().suspend(clarification);

    await executor.resumeJob(TENANT, id, 'keep');
    await flush();

    expect(jobAgent.resume).toHaveBeenLastCalledWith(runId, { answer: 'keep' }, expect.anything());
    expect(await store.listRuns(TENANT, [id])).toHaveLength(1);
  });
});

describe('clarifications', () => {
  it("passes the user's answer to the suspended tool, then the job carries on to completion", async () => {
    const { executor, createJob, job, store, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend(clarification);
    expect((await job(id)).interrupt).toMatchObject({ kind: 'clarification', scope: 'item-7' });

    await executor.resumeJob(TENANT, id, 'Discard it');
    await flush();

    const resumed = jobAgent.lastRun();
    expect(resumed.kind).toBe('resume');
    expect(resumed.input).toEqual({ answer: 'Discard it' });
    expect((await store.listEvents(TENANT, [id])).at(-1)!.message).toBe('Resumed with answer: Discard it');

    await completeJob(executor, id, 'Finished.');
    await resumed.finish();
    expect((await job(id)).state).toBe('Completed');
  });
});
