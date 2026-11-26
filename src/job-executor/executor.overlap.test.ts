// Generic overlap detection and resolution. Jobs use the generic `read_store`/`write_store` tools
// from GENERIC_ACCESS. No email concepts here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accessFor, conflicts } from './access';
import { GENERIC_ACCESS, markWorkDone, setupExecutor, TENANT } from './test-support/fakes';

afterEach(() => {
  vi.useRealTimers();
});

const reader = { reads: ['store'], writes: [] };
const writer = { reads: ['store'], writes: ['store'] };

describe('conflict rule (access.ts)', () => {
  it('never conflicts read with read', () => {
    expect(conflicts(reader, reader)).toEqual([]);
  });

  it('conflicts read with write, either way round', () => {
    expect(conflicts(reader, writer)).toEqual(['store (active job writes, new job reads)']);
    expect(conflicts(writer, reader)).toEqual(['store (new job writes, active job reads)']);
  });

  it('conflicts write with write', () => {
    expect(conflicts(writer, writer)).toEqual(['store (both write)']);
  });

  it('does not conflict on resources only one job touches', () => {
    expect(conflicts({ reads: [], writes: ['a'] }, { reads: [], writes: ['b'] })).toEqual([]);
  });

  it('treats an undeclared tool as a writer of its own resource', () => {
    expect(accessFor(['send_email'], GENERIC_ACCESS)).toEqual({ reads: [], writes: ['tool:send_email'] });
  });

  it("merges a job's tools into one access set without duplicates", () => {
    expect(accessFor(['read_store', 'write_store', 'ask_user'], GENERIC_ACCESS)).toEqual({
      reads: ['store'],
      writes: ['store', 'user:questions'],
    });
  });
});

describe('detection', () => {
  it('skips the goal comparison when no other job is active', async () => {
    const { createJob, overlapAgent } = setupExecutor();
    const job = await createJob();

    expect(job.state).toBe('Running');
    expect(overlapAgent.generate).not.toHaveBeenCalled();
    expect(job.events.at(-1)!.message).toMatch(/No active job/);
  });

  it('ignores finished jobs', async () => {
    const { executor, createJob, overlapAgent } = setupExecutor();
    const old = await createJob();
    executor.cancelJob(old.id);

    const job = await createJob();

    expect(job.state).toBe('Running');
    expect(overlapAgent.generate).not.toHaveBeenCalled();
  });

  it('ignores jobs in other tenants', async () => {
    const { createJob, overlapAgent } = setupExecutor();
    await createJob('Tidy', 'tenant-a');
    await createJob('Tidy', 'tenant-b');

    expect(overlapAgent.generate).not.toHaveBeenCalled();
  });

  it('skips the goal comparison when both jobs only read', async () => {
    const { createJob, jobAgent, overlapAgent } = setupExecutor();
    jobAgent.listTools.mockResolvedValue({ read_store: {} });
    await createJob('Report on the store');

    const job = await createJob('Report on the store again');

    expect(job.state).toBe('Running');
    expect(overlapAgent.generate).not.toHaveBeenCalled();
  });

  it('compares goals when a read-only job meets a writer', async () => {
    const { createJob, jobAgent, overlapAgent } = setupExecutor();
    await createJob('Tidy the store'); // writer
    jobAgent.listTools.mockResolvedValueOnce({ read_store: {} });

    await createJob('Report on the store');

    expect(overlapAgent.generate).toHaveBeenCalledTimes(1);
    expect(overlapAgent.prompt()).toContain('store (active job writes, new job reads)');
  });

  it('gives the overlap agent the new goal, the active jobs and what they conflict on', async () => {
    const { createJob, overlapAgent } = setupExecutor();
    const active = await createJob('Tidy the store');

    await createJob('Clean up the store');

    const prompt = overlapAgent.prompt();
    expect(prompt).toContain('Clean up the store');
    expect(prompt).toContain(active.id);
    expect(prompt).toContain('Tidy the store');
    expect(prompt).toContain('store (both write)');
  });

  it('holds the new job, without starting it, when the goals overlap', async () => {
    const { executor, createJob, jobAgent, overlapAgent } = setupExecutor();
    const listener = vi.fn();
    executor.registerInterruptListener(listener);
    const active = await createJob('Tidy the store');
    overlapAgent.replyOverlapping(active.id);

    const job = await createJob('Clean up the store');

    expect(job.state).toBe('Paused');
    expect(job.interrupt).toMatchObject({
      kind: 'overlap',
      jobId: job.id,
      overlaps: [
        {
          jobId: active.id,
          prompt: 'Tidy the store',
          state: 'Running',
          conflicts: ['store (both write)'],
          pendingQuestion: null,
          why: 'Same goal',
        },
      ],
    });
    expect(jobAgent.generate).toHaveBeenCalledTimes(1); // only the active job's run
    expect(listener).toHaveBeenCalledWith(job.interrupt);
  });

  it('starts the new job when the goals differ', async () => {
    const { createJob, overlapAgent } = setupExecutor();
    await createJob('Tidy the store');
    overlapAgent.reply('{"overlaps":[]}');

    const job = await createJob('Count the items in the store');

    expect(job.state).toBe('Running');
    expect(job.events.some((e) => /different goals/.test(e.message))).toBe(true);
  });

  it('only counts the jobs the overlap agent lists', async () => {
    const { createJob, overlapAgent } = setupExecutor();
    const a = await createJob('Tidy the store');
    const b = await createJob('Count the items'); // default reply: no overlap -> runs alongside
    overlapAgent.replyOverlapping(b.id);

    const job = await createJob('Count the items again');

    expect(job.interrupt?.kind === 'overlap' && job.interrupt.overlaps.map((o) => o.jobId)).toEqual([b.id]);
    expect(a.state).toBe('Running');
  });

  it('finds the JSON even when the reply wraps it in prose', async () => {
    const { createJob, overlapAgent } = setupExecutor();
    const active = await createJob();
    overlapAgent.reply(`Sure! Here you go: {"overlaps":[{"jobId":"${active.id}","why":"Same"}]} Hope that helps.`);

    const job = await createJob();

    expect(job.interrupt?.kind).toBe('overlap');
  });

  describe('when the goal comparison fails, it holds the job anyway', () => {
    it.each([
      ['the agent errors', (o: any) => o.failWith(new Error('rate limited'))],
      ['the check times out', (o: any) => o.failWith(new DOMException('The operation timed out.', 'TimeoutError'))],
      ['the reply is not JSON', (o: any) => o.reply('I think they overlap')],
      ['the reply has no overlaps list', (o: any) => o.reply('{"result":"yes"}')],
    ])('%s', async (_label, arrange) => {
      const { createJob, overlapAgent } = setupExecutor();
      const active = await createJob();
      arrange(overlapAgent);

      const job = await createJob();

      expect(job.state).toBe('Paused');
      expect(job.interrupt).toMatchObject({ kind: 'overlap', overlaps: [{ jobId: active.id }] });
      expect(job.interrupt?.kind === 'overlap' && job.interrupt.overlaps[0].why).toMatch(/Could not compare goals/);
    });
  });

  it('reports the question an active job is waiting on', async () => {
    const { createJob, jobAgent, overlapAgent } = setupExecutor();
    const active = await createJob();
    await jobAgent.lastRun().suspend({ kind: 'clarification', scope: 'item-7', reason: 'Keep it?' });
    overlapAgent.replyOverlapping(active.id);

    const job = await createJob();

    expect(job.interrupt?.kind === 'overlap' && job.interrupt.overlaps[0]).toMatchObject({
      state: 'Paused',
      pendingQuestion: 'item-7: Keep it?',
    });
  });

  it('counts a job that is still Starting as active (jobs created at the same time)', async () => {
    const { executor, createJob, overlapAgent } = setupExecutor();
    const active = await createJob();
    const releaseFirst = overlapAgent.hold();
    const first = executor.createJob({ prompt: 'Second', tenantId: TENANT }, 10);
    await vi.waitFor(() => expect(overlapAgent.generate).toHaveBeenCalledTimes(1));
    const secondId = executor.getJobs().find((j) => j.prompt === 'Second')!.id;

    const releaseSecond = overlapAgent.hold();
    const second = executor.createJob({ prompt: 'Third', tenantId: TENANT }, 10);
    await vi.waitFor(() => expect(overlapAgent.generate).toHaveBeenCalledTimes(2));

    expect(overlapAgent.prompt(1)).toContain(`${secondId} (Starting`);
    releaseFirst(JSON.stringify({ overlaps: [{ jobId: active.id, why: 'Same' }] }));
    releaseSecond(JSON.stringify({ overlaps: [{ jobId: active.id, why: 'Same' }, { jobId: secondId, why: 'Same' }] }));
    const [a, b] = await Promise.all([first, second]);
    expect(executor.getJob(a)!.state).toBe('Paused');
    expect(executor.getJob(b)!.state).toBe('Paused');
  });

  it('does not start a job cancelled during the overlap check', async () => {
    const { executor, createJob, jobAgent, overlapAgent } = setupExecutor();
    await createJob();
    const release = overlapAgent.hold();
    const pending = executor.createJob({ prompt: 'Second', tenantId: TENANT }, 10);
    await vi.waitFor(() => expect(overlapAgent.generate).toHaveBeenCalled());
    const id = executor.getJobs().find((j) => j.prompt === 'Second')!.id;

    executor.cancelJob(id);
    release('{"overlaps":[]}');
    await pending;

    expect(executor.getJob(id)!.state).toBe('Cancelled');
    expect(jobAgent.generate).toHaveBeenCalledTimes(1);
  });
});

describe('resolution', () => {
  // An active job plus a new job held because it overlaps with it.
  async function heldJob(extraActive = 0) {
    const ctx = setupExecutor();
    const active = [await ctx.createJob('Tidy the store')];
    for (let i = 0; i < extraActive; i++) active.push(await ctx.createJob(`Tidy the store ${i}`));
    ctx.overlapAgent.replyOverlapping(...active.map((j) => j.id));
    const held = await ctx.createJob('Clean up the store');
    expect(held.interrupt?.kind).toBe('overlap');
    return { ...ctx, active, held };
  }

  it('refuses resumeJob on a held job and points to resolveOverlap', async () => {
    const { executor, held } = await heldJob();
    expect(() => executor.resumeJob(held.id)).toThrow(/resolveOverlap/);
  });

  it('refuses resolveOverlap on a job that is not held', async () => {
    const { executor, active } = await heldJob();
    expect(() => executor.resolveOverlap(active[0].id, 'run-both')).toThrow(/not waiting on an overlap/);
  });

  it('abort: cancels the new job and leaves the active one alone', async () => {
    const { executor, jobAgent, active, held } = await heldJob();
    const activeRun = jobAgent.lastRun();

    const result = executor.resolveOverlap(held.id, 'abort');

    expect(result).toEqual({ cancelled: [held.id], started: null });
    expect(held.state).toBe('Cancelled');
    expect(held.events.at(-1)!.message).toMatch(/^Not started/);
    expect(active[0].state).toBe('Running');
    expect(activeRun.signal?.aborted).toBe(false);
  });

  it('replace: cancels every overlapping job, then starts the new one', async () => {
    const { executor, jobAgent, active, held } = await heldJob(1);
    const activeRuns = [...jobAgent.runs];
    let statesWhenNewRunStarted: string[] = [];
    jobAgent.onStart = () => (statesWhenNewRunStarted = active.map((j) => j.state));

    const result = executor.resolveOverlap(held.id, 'replace');

    expect(result).toEqual({ cancelled: active.map((j) => j.id), started: held.id });
    expect(statesWhenNewRunStarted).toEqual(['Cancelled', 'Cancelled']);
    for (const j of active) expect(j.events.at(-1)!.message).toBe(`Replaced by ${held.id}`);
    for (const run of activeRuns) expect(run.signal?.aborted).toBe(true);
    expect(held.state).toBe('Running');
  });

  it('replace: skips overlapping jobs that finished while the user was deciding', async () => {
    const { executor, jobAgent, active, held } = await heldJob();
    markWorkDone(executor, active[0].id);
    await jobAgent.runs[0].finish();
    expect(active[0].state).toBe('Completed');

    const result = executor.resolveOverlap(held.id, 'replace');

    expect(result.cancelled).toEqual([]);
    expect(active[0].state).toBe('Completed');
    expect(held.state).toBe('Running');
  });

  it('run-both: starts the new job alongside the active ones', async () => {
    const { executor, jobAgent, active, held } = await heldJob();

    const result = executor.resolveOverlap(held.id, 'run-both');

    expect(result).toEqual({ cancelled: [], started: held.id });
    expect(held.state).toBe('Running');
    expect(held.interrupt).toBeNull();
    expect(active[0].state).toBe('Running');
    expect(jobAgent.lastRun().options.memory.thread).toBe(held.id);
  });

  it('aborts a held job nobody answers about within the hold time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { held } = await heldJob();

    vi.advanceTimersByTime(60_000);

    expect(held.state).toBe('Cancelled');
    expect(held.events.at(-1)!.message).toMatch(/no answer to the overlap question/);
  });

  it('leaves a resolved job alone when the hold time runs out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { executor, held } = await heldJob();
    executor.resolveOverlap(held.id, 'run-both');

    vi.advanceTimersByTime(60_000);

    expect(held.state).toBe('Running');
  });
});
