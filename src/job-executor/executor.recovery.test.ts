// Recovery after a restart. Each test builds an executor (the "old process"), leaves its jobs in
// some state, then builds a second executor on the same store (the "new process") and calls
// recoverJobs(), as the app does on startup. The jobs table is the source of truth: only the
// current run of an active job is ever recovered.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeJob, flush, setupExecutor, TENANT } from './test-support/fakes';
import { memoryJobStore } from './persistence';

afterEach(() => {
  vi.useRealTimers();
});

// An old process with some jobs, and a function to start the new one on the same store.
function restartable() {
  const store = memoryJobStore();
  const old = setupExecutor({}, store);
  const restart = (options = {}) => setupExecutor(options, store);
  return { store, old, restart };
}

describe('recoverJobs', () => {
  it('does nothing when no job is active', async () => {
    const { old, restart } = restartable();
    const id = await old.createJob();
    await old.executor.cancelJob(TENANT, id);

    const fresh = restart();
    expect(await fresh.executor.recoverJobs()).toEqual({ recovered: 0 });
    expect(fresh.jobAgent.listActiveRuns).not.toHaveBeenCalled();
  });

  it('recovers a Running job’s run from its checkpoint, keeping the run id, and the job carries on', async () => {
    const { store, old, restart } = restartable();
    const id = await old.createJob();
    const runId = old.jobAgent.lastRun().runId; // the old process dies mid-run

    const fresh = restart();
    fresh.jobAgent.activeRunIds = [runId];
    await fresh.executor.recoverJobs();
    await flush();

    expect(fresh.jobAgent.recover).toHaveBeenCalledWith(runId, expect.objectContaining({ memory: { thread: id, resource: 'tenant-1' } }));
    expect(fresh.jobAgent.lastRun().options.requestContext.get('jobId')).toBe(id);
    expect(await store.getRun(TENANT, runId)).toMatchObject({ recoveries: 1, status: 'running' });
    expect((await store.listEvents(TENANT, [id])).at(-1)!.type).toBe('recovered');

    await completeJob(fresh.executor, id, 'Done after a restart.');
    await fresh.jobAgent.lastRun().finish();
    expect(await store.getJob(TENANT, id)).toMatchObject({ state: 'Completed', result: 'Done after a restart.', currentRunId: runId });
    expect(await store.listRuns(TENANT, [id])).toHaveLength(1);
  });

  it('starts a continuation run for a Running job whose run has no checkpoint', async () => {
    const { store, old, restart } = restartable();
    const id = await old.createJob();
    const oldRunId = old.jobAgent.lastRun().runId;

    const fresh = restart();
    await fresh.executor.recoverJobs(); // activeRunIds is empty
    await flush();

    expect(fresh.jobAgent.recover).not.toHaveBeenCalled();
    expect(fresh.jobAgent.stream).toHaveBeenCalledTimes(1);
    expect(fresh.jobAgent.lastRun().input[0].content).toContain('Continue the task');
    const job = (await store.getJob(TENANT, id))!;
    expect(job.currentRunId).not.toBe(oldRunId);
    expect((await store.listRuns(TENANT, [id])).map((r) => r.reason)).toEqual(['start', 'continue']);
  });

  it('completes a Running job whose agent had already called complete_job', async () => {
    const { store, old, restart } = restartable();
    const id = await old.createJob();
    await completeJob(old.executor, id, 'All done.'); // ...then the process died before the run ended

    const fresh = restart();
    await fresh.executor.recoverJobs();

    expect(await store.getJob(TENANT, id)).toMatchObject({ state: 'Completed', result: 'All done.' });
    expect(fresh.jobAgent.stream).not.toHaveBeenCalled();
    expect(fresh.jobAgent.recover).not.toHaveBeenCalled();
  });

  it('leaves a Paused job waiting, and resumes its suspended run from storage when answered', async () => {
    const { store, old, restart } = restartable();
    const id = await old.createJob();
    const runId = old.jobAgent.lastRun().runId;
    await old.jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'item-7', reason: 'Keep it?' });

    const fresh = restart();
    await fresh.executor.recoverJobs();
    expect(fresh.jobAgent.stream).not.toHaveBeenCalled();
    expect(fresh.jobAgent.recover).not.toHaveBeenCalled();
    expect((await store.getJob(TENANT, id))!.state).toBe('Paused');

    await fresh.executor.resumeJob(TENANT, id, 'Keep it');
    await flush();
    expect(fresh.jobAgent.resume).toHaveBeenCalledWith(runId, { answer: 'Keep it' }, expect.anything());
    expect((await store.getJob(TENANT, id))!.state).toBe('Running');
  });

  it('runs the overlap check again for a job that was Starting', async () => {
    const { store, restart } = restartable();
    const id = 'job-starting';
    await store.insertJob({ id, tenantId: 'tenant-1', prompt: 'Tidy', state: 'Starting', access: { reads: [], writes: ['store'] } });

    const fresh = restart();
    await fresh.executor.recoverJobs();
    await flush();

    expect((await store.getJob(TENANT, id))!.state).toBe('Running');
    expect(fresh.jobAgent.stream).toHaveBeenCalledTimes(1);
  });

  it('restarts the hold timer of a job held for an overlap, for the time that is left', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { store, old, restart } = restartable();
    const active = await old.createJob('Tidy the store');
    old.overlapAgent.replyOverlapping(active);
    const held = await old.createJob('Clean up the store');
    expect((await store.getJob(TENANT, held))!.interrupt.kind).toBe('overlap');

    const fresh = restart();
    fresh.jobAgent.activeRunIds = [old.jobAgent.runs[0].runId];
    await fresh.executor.recoverJobs();
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();

    expect((await store.getJob(TENANT, held))!.state).toBe('Cancelled');
  });

  it('never recovers a run whose job is no longer active, even if Mastra lists it', async () => {
    const { old, restart } = restartable();
    const id = await old.createJob();
    const runId = old.jobAgent.lastRun().runId;
    await completeJob(old.executor, id);
    await old.jobAgent.lastRun().finish();

    const fresh = restart();
    fresh.jobAgent.activeRunIds = [runId]; // e.g. its snapshot wasn't cleaned up
    await fresh.executor.recoverJobs();

    expect(fresh.jobAgent.recover).not.toHaveBeenCalled();
  });

  it('retries, rather than starting a new run, when the recovered run reports it is still claimed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { store, old, restart } = restartable();
    const id = await old.createJob();
    const runId = old.jobAgent.lastRun().runId;

    const fresh = restart({ recoveryRetryMs: 1_000 });
    fresh.jobAgent.activeRunIds = [runId];
    await fresh.executor.recoverJobs();
    await flush();
    // What Mastra reports, without an error code, while the dead process's claim hasn't lapsed yet.
    await fresh.jobAgent.lastRun().fail(
      new Error(`Durable run ${runId} is still being executed. Retry once it stops, or call recover(runId, { force: true }) to take it over.`),
    );

    expect(fresh.jobAgent.stream).not.toHaveBeenCalled(); // no continuation run
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(fresh.jobAgent.recover).toHaveBeenCalledTimes(2);
    expect((await store.getJob(TENANT, id))!.currentRunId).toBe(runId);
  });

  it('retries a run another process still claims, once the claim can have lapsed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { store, old, restart } = restartable();
    const id = await old.createJob();
    const runId = old.jobAgent.lastRun().runId;

    const fresh = restart({ recoveryRetryMs: 1_000 });
    fresh.jobAgent.activeRunIds = [runId];
    fresh.jobAgent.recover.mockImplementationOnce(async () => {
      throw Object.assign(new Error('run is still active'), { code: 'DURABLE_AGENT_RUN_ACTIVE' });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await fresh.executor.recoverJobs();
    await flush();
    expect(fresh.jobAgent.recover).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(fresh.jobAgent.recover).toHaveBeenCalledTimes(2);
    expect(await store.getRun(TENANT, runId)).toMatchObject({ recoveries: 2 });
    expect((await store.getJob(TENANT, id))!.state).toBe('Running');
  });
});
