// Concurrency and idempotency: every state change is a conditional transition, so concurrent changes
// can't overwrite each other, and a repeated request does nothing twice.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memoryJobStore } from './persistence';
import { completeJob, flush, setupExecutor, TENANT } from './test-support/fakes';

afterEach(() => {
  vi.useRealTimers();
});

describe('a cancel racing the run as it ends', () => {
  it('stays Cancelled when the run then completes the job', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();
    await completeJob(executor, id); // the agent called complete_job...
    await executor.cancelJob(TENANT, id); // ...then the user cancelled, before the run ended

    await jobAgent.lastRun().finish();

    expect(await job(id)).toMatchObject({ state: 'Cancelled', result: null });
  });

  it('stays Cancelled when the run then suspends', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const listener = vi.fn();
    executor.registerInterruptListener(listener);
    const id = await createJob();
    await executor.cancelJob(TENANT, id);

    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'x', reason: 'Keep it?' });

    expect(await job(id)).toMatchObject({ state: 'Cancelled', interrupt: null });
    expect(listener).not.toHaveBeenCalled();
  });

  it('stays Cancelled, and starts no new run, when the run then fails', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();
    await executor.cancelJob(TENANT, id);

    await jobAgent.lastRun().fail(new Error('boom'));

    expect((await job(id)).state).toBe('Cancelled');
    expect(jobAgent.stream).toHaveBeenCalledTimes(1);
  });

  it('a cancel during the overlap check stops the job from starting', async () => {
    const { executor, createJob, job, store, jobAgent, overlapAgent } = setupExecutor();
    await createJob();
    const release = overlapAgent.hold();
    const pending = executor.createJob({ prompt: 'Second', tenantId: TENANT });
    await vi.waitFor(() => expect(overlapAgent.generate).toHaveBeenCalled());
    const id = (await store.listJobs(TENANT)).find((j) => j.prompt === 'Second')!.id;

    await executor.cancelJob(TENANT, id);
    release('{"overlaps":[]}');
    await pending;
    await flush();

    expect((await job(id)).state).toBe('Cancelled');
    expect(jobAgent.stream).toHaveBeenCalledTimes(1); // only the first job's run
  });
});

describe('two resumes at once', () => {
  it('resumes the run only once; the other is refused', async () => {
    const { executor, createJob, job, events, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'x', reason: 'Keep it?' });

    const results = await Promise.allSettled([executor.resumeJob(TENANT, id, 'Yes'), executor.resumeJob(TENANT, id, 'No')]);
    await flush();

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(jobAgent.resume).toHaveBeenCalledTimes(1);
    expect((await events(id)).filter((e) => e.type === 'resumed')).toHaveLength(1);
    expect((await job(id)).state).toBe('Running');
  });
});

describe('createJob with an idempotency key', () => {
  it('returns the first job on a repeat, without checking overlaps or starting a run again', async () => {
    const { executor, store, jobAgent } = setupExecutor();
    const a = await executor.createJob({ tenantId: TENANT, prompt: 'Tidy', idempotencyKey: 'create_job:call-1' });
    await flush();
    const b = await executor.createJob({ tenantId: TENANT, prompt: 'Tidy', idempotencyKey: 'create_job:call-1' });
    await flush();

    expect(b).toBe(a);
    expect(await store.listJobs(TENANT)).toHaveLength(1);
    expect(jobAgent.stream).toHaveBeenCalledTimes(1);
  });

  it('returns the first job even while that first call is still running (the replay after a crash)', async () => {
    const { executor, store, overlapAgent } = setupExecutor();
    await executor.createJob({ tenantId: TENANT, prompt: 'Active' });
    const release = overlapAgent.hold(); // the first call is stuck in its overlap check
    const first = executor.createJob({ tenantId: TENANT, prompt: 'Tidy', idempotencyKey: 'k' });
    await vi.waitFor(() => expect(overlapAgent.generate).toHaveBeenCalled());

    const replay = await executor.createJob({ tenantId: TENANT, prompt: 'Tidy', idempotencyKey: 'k' });

    release('{"overlaps":[]}');
    expect(replay).toBe(await first);
    expect((await store.listJobs(TENANT)).filter((j) => j.prompt === 'Tidy')).toHaveLength(1);
  });
});

describe('the overlap hold deadline', () => {
  it('is stored when the hold starts, and later updates to the job do not move it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
    const store = memoryJobStore();
    const old = setupExecutor({ overlapHoldMs: 60_000 }, store);
    const active = await old.createJob('Tidy the store');
    old.overlapAgent.replyOverlapping(active);
    const held = await old.createJob('Clean up the store');
    expect((await old.job(held)).holdUntil).toBe('2026-01-01T10:01:00.000Z');

    // 50s later the held job is written to (which moves its updatedAt), and the process restarts.
    vi.setSystemTime(new Date('2026-01-01T10:00:50Z'));
    await store.transition(TENANT, held, { from: ['Paused'], patch: { pauseRequested: false } });
    expect((await old.job(held)).updatedAt).toBe('2026-01-01T10:00:50.000Z');
    const fresh = setupExecutor({ overlapHoldMs: 60_000 }, store);
    fresh.jobAgent.activeRunIds = [old.jobAgent.runs[0].runId];
    await fresh.executor.recoverJobs();

    // Only the 10s left until the stored deadline, not a fresh 60s.
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect((await fresh.job(held)).state).toBe('Cancelled');
  });
});

describe("the user's answers", () => {
  it('records an answer only for a clarification, with its question, as data', async () => {
    const { executor, createJob, events, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'paused', reason: 'Paused by request.' });
    await executor.resumeJob(TENANT, id, 'ignored: a pause has no question');
    await flush();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'item-7', reason: 'Keep item 7?' });
    await executor.resumeJob(TENANT, id, 'Keep it');
    await flush();

    const answered = (await events(id)).filter((e) => e.payload?.answer);
    expect(answered.map((e) => e.payload)).toEqual([{ question: 'Keep item 7?', answer: 'Keep it' }]);
  });

  it('does not count a question that was never answered', async () => {
    const { executor, createJob, job, jobAgent } = setupExecutor();
    const id = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'x', reason: 'Unanswered?' });
    await executor.cancelJob(TENANT, id); // never answered

    expect((await job(id)).result).toBeNull();
  });
});
