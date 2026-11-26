// Behaviour every JobStore must have. Run against the in-memory store (store.test.ts, offline) and
// the Postgres store (store.db.test.ts, `npm run test:db`), so the two can't drift apart.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { JobStore } from './store';

export function jobStoreContract(name: string, makeStore: () => JobStore) {
  describe(`JobStore contract: ${name}`, () => {
    let store: JobStore;
    let tenant: string;
    const access = { reads: ['store'], writes: ['store'] };
    const newJob = (prompt = 'Tidy the store') => store.insertJob({ id: `job-${randomUUID()}`, tenantId: tenant, prompt, state: 'Starting', access });

    beforeEach(() => {
      store = makeStore();
      tenant = `t-${randomUUID()}`; // a fresh tenant per test, so nothing needs cleaning up
    });

    it('stores optional instructions alongside the prompt', async () => {
      const job = await store.insertJob({ id: `job-${randomUUID()}`, tenantId: tenant, prompt: 'p', instructions: 'how', state: 'Starting', access });
      expect((await store.getJob(job.id))!.instructions).toBe('how');
    });

    it('inserts a job with defaults', async () => {
      const job = await newJob();
      expect(job).toMatchObject({
        tenantId: tenant,
        instructions: null,
        state: 'Starting',
        access,
        interrupt: null,
        pauseRequested: false,
        currentRunId: null,
        restartsWithoutToolCalls: 0,
        completionSummary: null,
        result: null,
        error: null,
        completedAt: null,
      });
      expect(await store.getJob(job.id)).toEqual(job);
    });

    it('updates fields, including the interrupt as JSON, and touches updatedAt', async () => {
      const job = await newJob();
      const interrupt = { kind: 'clarification', jobId: job.id, scope: 'item-7', reason: 'Keep it?' };
      const updated = await store.updateJob(job.id, { state: 'Paused', interrupt, pauseRequested: true, error: 'x' });
      expect(updated).toMatchObject({ state: 'Paused', interrupt, pauseRequested: true, error: 'x' });
      expect(updated.updatedAt >= job.updatedAt).toBe(true);
      expect(await store.updateJob(job.id, { interrupt: null })).toMatchObject({ interrupt: null });
    });

    it('refuses to update an unknown job', async () => {
      await expect(store.updateJob('job-nope', { state: 'Running' })).rejects.toThrow(/Unknown job/);
    });

    it('lists jobs by tenant and state', async () => {
      const a = await newJob('a');
      const b = await newJob('b');
      await store.updateJob(b.id, { state: 'Running' });
      const ids = (await store.listJobs({ tenantId: tenant })).map((j) => j.id).sort();
      expect(ids).toEqual([a.id, b.id].sort());
      expect((await store.listJobs({ tenantId: tenant, states: ['Running'] })).map((j) => j.id)).toEqual([b.id]);
    });

    describe('runs', () => {
      it('starts a run and makes it the job’s current run', async () => {
        const job = await newJob();
        const run = await store.startRun({ runId: `run-${randomUUID()}`, jobId: job.id, reason: 'start' });
        expect(run).toMatchObject({ jobId: job.id, reason: 'start', status: 'running', recoveries: 0, toolCalls: 0, endedAt: null });
        expect((await store.getJob(job.id))!.currentRunId).toBe(run.runId);
      });

      it('keeps every run of a job, and counts tool calls and recoveries', async () => {
        const job = await newJob();
        const first = await store.startRun({ runId: `run-${randomUUID()}`, jobId: job.id, reason: 'start' });
        await store.incrementRun(first.runId, 'toolCalls');
        await store.incrementRun(first.runId, 'toolCalls');
        await store.updateRun(first.runId, { status: 'finished', endedAt: new Date().toISOString() });
        const second = await store.startRun({ runId: `run-${randomUUID()}`, jobId: job.id, reason: 'continue' });
        await store.incrementRun(second.runId, 'recoveries');

        const runs = await store.listRuns(job.id);
        expect(runs.map((r) => [r.reason, r.status, r.toolCalls, r.recoveries])).toEqual([
          ['start', 'finished', 2, 0],
          ['continue', 'running', 0, 1],
        ]);
        expect((await store.getJob(job.id))!.currentRunId).toBe(second.runId);
      });
    });

    describe('events', () => {
      it('records events in order', async () => {
        const job = await newJob();
        await store.addEvent(job.id, 'created', 'one');
        await store.addEvent(job.id, 'interrupt', 'two');
        expect((await store.listEvents(job.id)).map((e) => [e.type, e.message])).toEqual([
          ['created', 'one'],
          ['interrupt', 'two'],
        ]);
      });

      it("lists a tenant's latest interrupt events, newest first", async () => {
        const a = await newJob('a');
        const b = await newJob('b');
        await store.addEvent(a.id, 'interrupt', 'first');
        await store.addEvent(a.id, 'progress', 'not an interrupt');
        await store.addEvent(b.id, 'interrupt', 'second');
        const feed = await store.listInterruptEvents(tenant, 10);
        expect(feed.map((e) => [e.jobId, e.message])).toEqual([
          [b.id, 'second'],
          [a.id, 'first'],
        ]);
        expect(await store.listInterruptEvents(tenant, 1)).toHaveLength(1);
      });
    });
  });
}
