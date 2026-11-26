// Generic interrupts: a tool suspends the run (permission, clarification, external pause), the job
// becomes Paused, listeners are told, and resumeJob continues the same run. No email concepts here.
import { describe, expect, it, vi } from 'vitest';
import type { Interruption } from './executor';
import { markWorkDone, setupExecutor } from './test-support/fakes';

const permission = { kind: 'permission', tool: 'write_store', connector: 'drive', reason: 'Store access is missing.' };
const clarification = { kind: 'clarification', scope: 'item-7', reason: 'Keep or discard item 7?' };

describe('a run that suspends', () => {
  it('pauses the job with the interrupt and logs it', async () => {
    const { createJob, jobAgent } = setupExecutor();
    const job = await createJob();

    await jobAgent.lastRun().suspend(permission, 'run-abc');

    expect(job.state).toBe('Paused');
    expect(job.interrupt).toEqual({ ...permission, jobId: job.id });
    expect(job.events.at(-1)).toMatchObject({ type: 'interrupt', message: `permission: ${permission.reason}` });
  });

  it('treats a suspension without a payload as a pause', async () => {
    const { createJob, jobAgent } = setupExecutor();
    const job = await createJob();

    await jobAgent.lastRun().suspend(undefined);

    expect(job.state).toBe('Paused');
    expect(job.interrupt).toMatchObject({ kind: 'paused', jobId: job.id });
  });

  it('does not count as an early stop: no restart', async () => {
    const { createJob, jobAgent } = setupExecutor();
    await createJob();

    await jobAgent.lastRun().suspend(clarification);

    expect(jobAgent.generate).toHaveBeenCalledTimes(1);
  });
});

describe('interrupt listeners', () => {
  it('notifies every listener with the interrupt', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const a = vi.fn();
    const b = vi.fn();
    executor.registerInterruptListener(a);
    executor.registerInterruptListener(b);
    const job = await createJob();

    await jobAgent.lastRun().suspend(clarification);

    const expected: Interruption = { ...(clarification as any), jobId: job.id };
    expect(a).toHaveBeenCalledWith(expected);
    expect(b).toHaveBeenCalledWith(expected);
  });

  it('keeps going when a listener throws', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const good = vi.fn();
    executor.registerInterruptListener(() => {
      throw new Error('listener broke');
    });
    executor.registerInterruptListener(good);
    const job = await createJob();

    await jobAgent.lastRun().suspend(permission);

    expect(good).toHaveBeenCalled();
    expect(job.state).toBe('Paused');
  });

  it('stops notifying a listener once it is unregistered', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const listener = vi.fn();
    const unregister = executor.registerInterruptListener(listener);
    unregister();
    await createJob();

    await jobAgent.lastRun().suspend(permission);

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('external pause', () => {
  it('pauses through the interrupt path and resumes the same run', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();

    executor.pauseJob(job.id);
    // The next tool call sees pauseRequested and suspends with a 'paused' interrupt.
    await jobAgent.lastRun().suspend({ kind: 'paused', reason: 'Paused by request.' }, 'run-1');
    expect(job.state).toBe('Paused');

    executor.resumeJob(job.id);

    expect(job.state).toBe('Running');
    expect(job.pauseRequested).toBe(false);
    expect(job.interrupt).toBeNull();
    expect(jobAgent.resumeGenerate).toHaveBeenCalledWith(
      { answer: '' },
      expect.objectContaining({ runId: 'run-1', memory: { thread: job.id, resource: job.tenantId } }),
    );
    expect(job.events.at(-1)).toMatchObject({ type: 'resumed', message: 'Resumed after paused' });
  });
});

describe('internal interrupts', () => {
  it('can suspend again after resuming (e.g. permission still missing)', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    await jobAgent.lastRun().suspend(permission, 'run-1');

    executor.resumeJob(job.id);
    await jobAgent.lastRun().suspend(permission, 'run-1');

    expect(job.state).toBe('Paused');
    expect(job.interrupt?.kind).toBe('permission');
  });

  it('resumes from the latest run id', async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    await jobAgent.lastRun().suspend(permission, 'run-1');
    executor.resumeJob(job.id);
    await jobAgent.lastRun().suspend(clarification, 'run-2');

    executor.resumeJob(job.id, 'keep');

    expect(jobAgent.resumeGenerate).toHaveBeenLastCalledWith({ answer: 'keep' }, expect.objectContaining({ runId: 'run-2' }));
  });
});

describe('clarifications', () => {
  it("passes the user's answer to the suspended tool, then the job carries on to completion", async () => {
    const { executor, createJob, jobAgent } = setupExecutor();
    const job = await createJob();
    await jobAgent.lastRun().suspend(clarification, 'run-1');
    expect(job.interrupt).toMatchObject({ kind: 'clarification', scope: 'item-7' });

    executor.resumeJob(job.id, 'Discard it');

    const resumed = jobAgent.lastRun();
    expect(resumed.kind).toBe('resume');
    expect(resumed.input).toEqual({ answer: 'Discard it' });
    expect(job.events.at(-1)!.message).toBe('Resumed with answer: Discard it');

    markWorkDone(executor, job.id);
    await resumed.finish({ text: 'Finished.' });
    expect(job.state).toBe('Completed');
  });
});
