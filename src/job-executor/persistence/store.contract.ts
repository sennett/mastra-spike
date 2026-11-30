// Behaviour every JobStore must have. Run against the in-memory store (in-memory.test.ts, offline) and the
// Postgres store (postgres.db.test.ts, `npm run test:db`), so the two can't drift apart.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { JOB_STATES, type JobStore, type NewJob } from './istore';

export function jobStoreContract(name: string, makeStore: () => JobStore) {
  describe(`JobStore contract: ${name}`, () => {
    let store: JobStore;
    let tenant: string;
    let other: string;
    const access = { reads: ['store'], writes: ['store'] };
    const newJob = async (overrides: Partial<NewJob> = {}) =>
      (await store.insertJob({ id: `job-${randomUUID()}`, tenantId: tenant, prompt: 'Tidy the store', state: 'Starting', access, ...overrides })).job;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    beforeEach(() => {
      store = makeStore();
      tenant = `t-${randomUUID()}`; // fresh tenants per test, so nothing needs cleaning up
      other = `t-${randomUUID()}`;
    });

    describe('jobs', () => {
      it('inserts a job with defaults', async () => {
        const job = await newJob();
        expect(job).toMatchObject({
          tenantId: tenant,
          idempotencyKey: null,
          instructions: null,
          state: 'Starting',
          access,
          interrupt: null,
          holdUntil: null,
          pauseRequested: false,
          currentRunId: null,
          restartsWithoutToolCalls: 0,
          completionSummary: null,
          result: null,
          error: null,
          completedAt: null,
        });
        expect(await store.getJob(tenant, job.id)).toEqual(job);
      });

      it('stores optional instructions alongside the prompt', async () => {
        const job = await newJob({ instructions: 'how' });
        expect((await store.getJob(tenant, job.id))!.instructions).toBe('how');
      });

      it('creates a job once per idempotency key, returning the existing one on a repeat', async () => {
        const first = await store.insertJob({ id: `job-${randomUUID()}`, tenantId: tenant, prompt: 'p', state: 'Starting', access, idempotencyKey: 'create_job:call-1' });
        const again = await store.insertJob({ id: `job-${randomUUID()}`, tenantId: tenant, prompt: 'p', state: 'Starting', access, idempotencyKey: 'create_job:call-1' });
        expect(first.created).toBe(true);
        expect(again).toEqual({ job: first.job, created: false });
        expect(await store.listJobs(tenant)).toHaveLength(1);
      });

      it('scopes idempotency keys to the tenant', async () => {
        await store.insertJob({ id: `job-${randomUUID()}`, tenantId: tenant, prompt: 'p', state: 'Starting', access, idempotencyKey: 'k' });
        const theirs = await store.insertJob({ id: `job-${randomUUID()}`, tenantId: other, prompt: 'p', state: 'Starting', access, idempotencyKey: 'k' });
        expect(theirs.created).toBe(true);
      });

      it('lists jobs newest first, filtered by state, a page at a time', async () => {
        const a = await newJob();
        await sleep(5);
        const b = await newJob();
        await sleep(5);
        const c = await newJob();
        await store.transition(tenant, b.id, { from: ['Starting'], patch: { state: 'Running' } });

        expect((await store.listJobs(tenant)).map((j) => j.id)).toEqual([c.id, b.id, a.id]);
        expect((await store.listJobs(tenant, { states: ['Running'] })).map((j) => j.id)).toEqual([b.id]);
        const page1 = await store.listJobs(tenant, { limit: 2 });
        expect(page1.map((j) => j.id)).toEqual([c.id, b.id]);
        const last = page1.at(-1)!;
        expect((await store.listJobs(tenant, { limit: 2, before: { createdAt: last.createdAt, id: last.id } })).map((j) => j.id)).toEqual([a.id]);
      });

      it("never returns another tenant's jobs", async () => {
        const mine = await newJob();
        const theirs = (await store.insertJob({ id: `job-${randomUUID()}`, tenantId: other, prompt: 'p', state: 'Running', access })).job;
        expect((await store.listJobs(tenant)).map((j) => j.id)).toEqual([mine.id]);
        expect(await store.getJob(tenant, theirs.id)).toBeUndefined();
        expect(await store.transition(tenant, theirs.id, { from: JOB_STATES, patch: { state: 'Cancelled' } })).toBeNull();
        expect((await store.getJob(other, theirs.id))!.state).toBe('Running');
      });

      it('lists every active job, across tenants, for startup recovery', async () => {
        const mine = await newJob();
        const theirs = (await store.insertJob({ id: `job-${randomUUID()}`, tenantId: other, prompt: 'p', state: 'Paused', access })).job;
        const done = await newJob();
        await store.transition(tenant, done.id, { from: ['Starting'], patch: { state: 'Completed' } });
        const ids = (await store.listActiveJobsForRecovery()).map((j) => j.id);
        expect(ids).toEqual(expect.arrayContaining([mine.id, theirs.id]));
        expect(ids).not.toContain(done.id);
      });
    });

    describe('transition', () => {
      it('applies the patch, a run change and an event together, and returns the updated job', async () => {
        const job = await newJob();
        const runId = `run-${randomUUID()}`;
        const interrupt = { kind: 'clarification', jobId: job.id, scope: 'item-7', reason: 'Keep it?' };

        const started = await store.transition(tenant, job.id, { from: ['Starting'], patch: { state: 'Running' }, startRun: { runId, reason: 'start' } });
        expect(started).toMatchObject({ state: 'Running', currentRunId: runId });

        const paused = await store.transition(tenant, job.id, {
          from: ['Running'],
          patch: { state: 'Paused', interrupt },
          runStatus: { runId, status: 'suspended' },
          event: { type: 'interrupt', message: 'clarification: Keep it?', payload: { interrupt } },
        });
        expect(paused).toMatchObject({ state: 'Paused', interrupt });
        expect(await store.getRun(tenant, runId)).toMatchObject({ status: 'suspended', endedAt: null });
        expect((await store.listEvents(tenant, [job.id])).at(-1)).toMatchObject({ type: 'interrupt', payload: { interrupt } });
      });

      it('does nothing and returns null when the job is no longer in an expected state', async () => {
        const job = await newJob();
        await store.transition(tenant, job.id, { from: ['Starting'], patch: { state: 'Cancelled' }, event: { type: 'cancelled', message: 'x' } });

        const lost = await store.transition(tenant, job.id, {
          from: ['Starting', 'Running'],
          patch: { state: 'Paused' },
          startRun: { runId: `run-${randomUUID()}`, reason: 'start' },
          event: { type: 'interrupt', message: 'should not be written' },
        });

        expect(lost).toBeNull();
        expect((await store.getJob(tenant, job.id))!.state).toBe('Cancelled');
        expect(await store.listRuns(tenant, [job.id])).toEqual([]);
        expect((await store.listEvents(tenant, [job.id])).map((e) => e.type)).toEqual(['cancelled']);
      });

      it('lets only one of two concurrent transitions from the same state win', async () => {
        const job = await newJob();
        await store.transition(tenant, job.id, { from: ['Starting'], patch: { state: 'Paused' } });

        const results = await Promise.all([
          store.transition(tenant, job.id, { from: ['Paused'], patch: { state: 'Running' }, event: { type: 'resumed', message: 'a' } }),
          store.transition(tenant, job.id, { from: ['Paused'], patch: { state: 'Running' }, event: { type: 'resumed', message: 'b' } }),
        ]);

        expect(results.filter(Boolean)).toHaveLength(1);
        expect((await store.listEvents(tenant, [job.id])).filter((e) => e.type === 'resumed')).toHaveLength(1);
      });

      it('ends a run when it is given a final status', async () => {
        const job = await newJob();
        const runId = `run-${randomUUID()}`;
        await store.transition(tenant, job.id, { from: ['Starting'], patch: { state: 'Running' }, startRun: { runId, reason: 'start' } });
        await store.transition(tenant, job.id, { from: ['Running'], patch: { state: 'Completed' }, runStatus: { runId, status: 'finished' } });
        expect((await store.getRun(tenant, runId))!.endedAt).not.toBeNull();
      });
    });

    describe('runs', () => {
      it('keeps every run of a job, oldest first, and counts tool calls and recoveries', async () => {
        const job = await newJob();
        const first = `run-${randomUUID()}`;
        const second = `run-${randomUUID()}`;
        await store.transition(tenant, job.id, { from: ['Starting'], patch: { state: 'Running' }, startRun: { runId: first, reason: 'start' } });
        await store.incrementRun(tenant, first, 'toolCalls');
        await store.incrementRun(tenant, first, 'toolCalls');
        await sleep(5);
        await store.transition(tenant, job.id, {
          from: ['Running'],
          runStatus: { runId: first, status: 'finished' },
          startRun: { runId: second, reason: 'continue' },
        });
        await store.incrementRun(tenant, second, 'recoveries');

        expect((await store.listRuns(tenant, [job.id])).map((r) => [r.runId, r.reason, r.status, r.toolCalls, r.recoveries])).toEqual([
          [first, 'start', 'finished', 2, 0],
          [second, 'continue', 'running', 0, 1],
        ]);
        expect((await store.getJob(tenant, job.id))!.currentRunId).toBe(second);
      });

      it("never returns or changes another tenant's runs", async () => {
        const theirs = (await store.insertJob({ id: `job-${randomUUID()}`, tenantId: other, prompt: 'p', state: 'Starting', access })).job;
        const runId = `run-${randomUUID()}`;
        await store.transition(other, theirs.id, { from: ['Starting'], patch: { state: 'Running' }, startRun: { runId, reason: 'start' } });

        await store.incrementRun(tenant, runId, 'toolCalls');
        expect(await store.getRun(tenant, runId)).toBeUndefined();
        expect(await store.listRuns(tenant, [theirs.id])).toEqual([]);
        expect((await store.getRun(other, runId))!.toolCalls).toBe(0);
      });
    });

    describe('events', () => {
      it('records events in order, with their payloads, for several jobs at once', async () => {
        const a = await newJob();
        const b = await newJob();
        await store.addEvent(tenant, a.id, 'created', 'one');
        await store.addEvent(tenant, b.id, 'created', 'two');
        await store.addEvent(tenant, a.id, 'resumed', 'three', { question: 'Keep?', answer: 'Yes' });
        expect((await store.listEvents(tenant, [a.id, b.id])).map((e) => [e.jobId, e.message, e.payload])).toEqual([
          [a.id, 'one', null],
          [b.id, 'two', null],
          [a.id, 'three', { question: 'Keep?', answer: 'Yes' }],
        ]);
      });

      it("lists a tenant's latest interrupt events, newest first, without other tenants'", async () => {
        const a = await newJob();
        const b = await newJob();
        const theirs = (await store.insertJob({ id: `job-${randomUUID()}`, tenantId: other, prompt: 'p', state: 'Starting', access })).job;
        await store.addEvent(tenant, a.id, 'interrupt', 'first');
        await store.addEvent(tenant, a.id, 'progress', 'not an interrupt');
        await store.addEvent(other, theirs.id, 'interrupt', 'theirs');
        await store.addEvent(tenant, b.id, 'interrupt', 'second');

        expect((await store.listInterruptEvents(tenant, 10)).map((e) => [e.jobId, e.message])).toEqual([
          [b.id, 'second'],
          [a.id, 'first'],
        ]);
        expect(await store.listInterruptEvents(tenant, 1)).toHaveLength(1);
        expect(await store.listEvents(tenant, [theirs.id])).toEqual([]);
      });
    });
  });
}
