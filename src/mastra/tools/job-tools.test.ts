// The chat agent's create_job tool. When the new job overlaps an active job, the tool itself asks
// the user (by suspending with the choices) instead of relying on the model to ask, and applies
// the answer when the run is resumed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeJobAgent, fakeMastra, fakeOverlapAgent } from '../../jobs/test-support/fakes';

const TENANT = 'demo-tenant';

async function load() {
  vi.resetModules();
  const { jobExecutor } = await import('../../jobs/executor');
  const { jobTools } = await import('../../jobs/tools');
  const { createJobTool, DEMO_TENANT } = await import('./job-tools');
  const overlapAgent = fakeOverlapAgent();
  jobExecutor.attach(fakeMastra({ inboxTriageAgent: fakeJobAgent(Object.keys(jobTools)), overlapAgent }));

  const suspend = vi.fn(async (_payload: unknown) => {});
  const agentCtx = (extra: Record<string, unknown> = {}) => ({ agent: { threadId: 'chat-1', toolCallId: 'call-1', suspend, ...extra } });
  const createJob = (prompt: string, ctx: unknown = agentCtx()) => (createJobTool as any).execute({ prompt }, ctx) as Promise<any>;
  const resume = (jobId: string | undefined, choice: string) =>
    createJob('ignored on resume', agentCtx({ resumeData: { choice }, suspendPayload: jobId ? { jobId } : {} }));

  // An active job, plus the arrangement that makes the next job overlap with it.
  const active = await createJob('Triage my inbox');
  overlapAgent.replyOverlapping(active.jobId);

  return { jobExecutor, DEMO_TENANT, overlapAgent, suspend, createJob, resume, active, suspended: () => suspend.mock.calls[0]?.[0] as any };
}

let t: Awaited<ReturnType<typeof load>>;
beforeEach(async () => {
  t = await load();
});

describe('create_job', () => {
  it('starts a job straight away when nothing overlaps', () => {
    expect(t.DEMO_TENANT).toBe(TENANT);
    expect(t.active).toMatchObject({ state: 'Running', jobId: expect.stringMatching(/^job-/) });
    expect(t.suspend).not.toHaveBeenCalled();
  });

  describe('when the new job overlaps an active job', () => {
    it('asks the user itself, by suspending with the three choices', async () => {
      await t.createJob('Clean up my email');

      const held = t.jobExecutor.getJobs().find((j) => j.prompt === 'Clean up my email')!;
      expect(held.state).toBe('Paused');
      expect(t.suspend).toHaveBeenCalledTimes(1);
      const payload = t.suspended();
      expect(payload).toMatchObject({
        jobId: held.id,
        selectionMode: 'single_select',
        overlappingJobs: [{ jobId: t.active.jobId, state: 'Running' }],
      });
      expect(payload.question).toContain(t.active.jobId);
      expect(payload.options.map((o: any) => o.label)).toEqual(['abort', 'replace', 'run-both']);
      for (const o of payload.options) expect(o.description).toBeTruthy();
    });

    it('falls back to returning the choices when there is no agent run to suspend', async () => {
      const out = await t.createJob('Clean up my email', {}); // no agent context

      expect(out).toMatchObject({ needsUserConfirmation: true, overlappingJobs: [{ jobId: t.active.jobId }] });
    });
  });

  describe('when resumed with the user’s choice', () => {
    async function held() {
      await t.createJob('Clean up my email');
      return t.suspended().jobId as string;
    }

    it('abort: cancels the held job and creates no new one', async () => {
      const jobId = await held();
      const before = t.jobExecutor.getJobs().length;

      const out = await t.resume(jobId, 'abort');

      expect(out).toMatchObject({ ok: true, jobId, choice: 'abort', cancelled: [jobId], started: null });
      expect(t.jobExecutor.getJob(jobId)!.state).toBe('Cancelled');
      expect(t.jobExecutor.getJob(t.active.jobId)!.state).toBe('Running');
      expect(t.jobExecutor.getJobs()).toHaveLength(before);
    });

    it('replace: cancels the active job and starts the held one', async () => {
      const jobId = await held();

      const out = await t.resume(jobId, 'replace');

      expect(out).toMatchObject({ ok: true, choice: 'replace', cancelled: [t.active.jobId], started: jobId });
      expect(t.jobExecutor.getJob(t.active.jobId)!.state).toBe('Cancelled');
      expect(t.jobExecutor.getJob(jobId)!.state).toBe('Running');
    });

    it('run-both: starts the held job alongside the active one', async () => {
      const jobId = await held();

      const out = await t.resume(jobId, 'run-both');

      expect(out).toMatchObject({ ok: true, choice: 'run-both', cancelled: [], started: jobId });
      expect(t.jobExecutor.getJob(t.active.jobId)!.state).toBe('Running');
      expect(t.jobExecutor.getJob(jobId)!.state).toBe('Running');
    });

    it("says the user already answered, and what happened, so the model doesn't ask again", async () => {
      const jobId = await held();

      const abort = await t.resume(jobId, 'abort');
      expect(abort).toMatchObject({ userAlreadyAnswered: true, userChoice: 'abort' });
      expect(abort.outcome).toContain(`${jobId} was not started`);
      expect(abort.outcome).toContain(t.active.jobId);
    });

    it.each([
      ['replace', (active: string, held: string) => [`${active}`, `cancelled`, `${held} has started`]],
      ['run-both', (active: string, held: string) => [`${held} has started`, `alongside ${active}`]],
    ])('%s: the outcome names what was cancelled and what started', async (choice, expected) => {
      const jobId = await held();

      const out = await t.resume(jobId, choice);

      for (const fragment of expected(t.active.jobId, jobId)) expect(out.outcome).toContain(fragment);
    });

    it('does not suspend again when resumed', async () => {
      const jobId = await held();
      t.suspend.mockClear();

      await t.resume(jobId, 'run-both');

      expect(t.suspend).not.toHaveBeenCalled();
    });

    it('reports an error, without throwing, when the held job was already resolved', async () => {
      const jobId = await held();
      t.jobExecutor.resolveOverlap(jobId, 'abort'); // e.g. from the jobs page, or it expired

      const out = await t.resume(jobId, 'run-both');

      expect(out).toMatchObject({ ok: false, error: expect.stringContaining('not waiting on an overlap') });
    });

    it('reports an error when the suspended call did not record which job was held', async () => {
      await held();

      const out = await t.resume(undefined, 'abort');

      expect(out).toMatchObject({ ok: false });
    });
  });
});
