// The chat agent's job tools, tested against the Job Executor's public interface (mocked), not its
// internals. The executor's own behaviour is covered in src/job-executor; the two together are
// covered end to end by integration-tests/.
//
// create_job: when the new job overlaps an active one, the tool asks the user itself (by
// suspending with the choices) rather than relying on the model to ask, and applies the answer
// when the run is resumed.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../job-executor', () => ({
  DEMO_TENANT: 'demo-tenant',
  createJob: vi.fn(),
  getJob: vi.fn(),
  getJobs: vi.fn(),
  pauseJob: vi.fn(),
  resumeJob: vi.fn(),
  cancelJob: vi.fn(),
  resolveOverlap: vi.fn(),
}));

import * as jobExecutor from '../../job-executor';
import { cancelJobTool, createJobTool, listJobsTool, pauseJobTool, resolveJobOverlapTool, resumeJobTool } from './job-tools';

const je = vi.mocked(jobExecutor);
const exec = (tool: any, input: any, ctx: unknown = {}) => tool.execute(input, ctx) as Promise<any>;

// Public job views as the interface returns them.
const runningJob = { id: 'job-new', state: 'Running', total: 4, processed: 0, interrupt: null, events: [] } as any;
const heldJob = {
  id: 'job-new',
  state: 'Paused',
  total: 4,
  processed: 0,
  events: [],
  interrupt: {
    kind: 'overlap',
    jobId: 'job-new',
    reason: '...',
    overlaps: [
      {
        jobId: 'job-old',
        prompt: 'Triage my inbox',
        state: 'Running',
        processed: 1,
        total: 4,
        conflicts: ['gmail:inbox (both write)'],
        pendingQuestion: null,
        why: 'Same goal',
      },
    ],
  },
} as any;

const suspend = vi.fn(async (_payload: unknown) => {});
const agentCtx = (extra: Record<string, unknown> = {}) => ({ agent: { threadId: 'chat-1', toolCallId: 'call-1', suspend, ...extra } });
const resumeCtx = (jobId: string | undefined, choice: string) => agentCtx({ resumeData: { choice }, suspendPayload: jobId ? { jobId } : {} });

beforeEach(() => {
  for (const fn of Object.values(je)) if (typeof fn === 'function' && 'mockReset' in fn) (fn as any).mockReset();
  suspend.mockClear();
});

describe('create_job', () => {
  it('starts a job for the demo tenant and reports it, when nothing overlaps', async () => {
    je.createJob.mockResolvedValue(runningJob);

    const out = await exec(createJobTool, { prompt: 'Triage my inbox' }, agentCtx());

    expect(je.createJob).toHaveBeenCalledWith({ prompt: 'Triage my inbox', tenantId: 'demo-tenant' });
    expect(out).toMatchObject({ jobId: 'job-new', state: 'Running', emailsToProcess: 4 });
    expect(suspend).not.toHaveBeenCalled();
  });

  describe('when the new job overlaps an active job', () => {
    it('asks the user itself, by suspending with the three choices', async () => {
      je.createJob.mockResolvedValue(heldJob);

      await exec(createJobTool, { prompt: 'Clean up my email' }, agentCtx());

      expect(suspend).toHaveBeenCalledTimes(1);
      const payload = suspend.mock.calls[0][0] as any;
      expect(payload).toMatchObject({
        jobId: 'job-new',
        selectionMode: 'single_select',
        overlappingJobs: [{ jobId: 'job-old', state: 'Running', progress: '1/4', conflictsOn: ['gmail:inbox (both write)'], why: 'Same goal' }],
      });
      expect(payload.question).toContain('job-old');
      expect(payload.question).toContain('job-new has not started');
      expect(payload.options.map((o: any) => o.label)).toEqual(['abort', 'replace', 'run-both']);
      for (const o of payload.options) expect(o.description).toBeTruthy();
    });

    it('falls back to returning the choices when there is no agent run to suspend', async () => {
      je.createJob.mockResolvedValue(heldJob);

      const out = await exec(createJobTool, { prompt: 'Clean up my email' }, {});

      expect(out).toMatchObject({ needsUserConfirmation: true, overlappingJobs: [{ jobId: 'job-old' }] });
    });
  });

  describe("when resumed with the user's choice", () => {
    beforeEach(() => {
      je.getJob.mockReturnValue(heldJob);
    });

    it.each([
      ['abort', { cancelled: ['job-new'], started: null }, ['job-new was not started', 'job-old carries on']],
      ['replace', { cancelled: ['job-old'], started: 'job-new' }, ['job-old cancelled', 'job-new has started']],
      ['run-both', { cancelled: [], started: 'job-new' }, ['job-new has started', 'alongside job-old']],
    ] as const)('%s: resolves the held job, creates no new one, and says the user already answered', async (choice, result, fragments) => {
      je.resolveOverlap.mockReturnValue(result as any);

      const out = await exec(createJobTool, { prompt: 'ignored on resume' }, resumeCtx('job-new', choice));

      expect(je.resolveOverlap).toHaveBeenCalledWith('job-new', choice);
      expect(je.createJob).not.toHaveBeenCalled();
      expect(suspend).not.toHaveBeenCalled();
      expect(out).toMatchObject({ ok: true, userAlreadyAnswered: true, userChoice: choice, ...result });
      for (const f of fragments) expect(out.outcome).toContain(f);
      expect(out.outcome).toMatch(/Do not ask them again/);
    });

    it('reports an error, without throwing, when the held job was already resolved', async () => {
      je.resolveOverlap.mockImplementation(() => {
        throw new Error('Job job-new is not waiting on an overlap decision');
      });

      const out = await exec(createJobTool, { prompt: 'x' }, resumeCtx('job-new', 'run-both'));

      expect(out).toMatchObject({ ok: false, error: expect.stringContaining('not waiting on an overlap') });
    });

    it('reports an error when the suspended call did not record which job was held', async () => {
      const out = await exec(createJobTool, { prompt: 'x' }, resumeCtx(undefined, 'abort'));

      expect(out).toMatchObject({ ok: false });
      expect(je.resolveOverlap).not.toHaveBeenCalled();
    });
  });
});

describe('list_jobs', () => {
  it("lists the demo tenant's jobs without their event logs", async () => {
    je.getJobs.mockReturnValue([{ ...runningJob, events: [{ type: 'created' }] }]);

    const out = await exec(listJobsTool, {});

    expect(je.getJobs).toHaveBeenCalledWith('demo-tenant');
    expect(out.jobs).toEqual([{ id: 'job-new', state: 'Running', total: 4, processed: 0, interrupt: null }]);
  });
});

describe('pause_job', () => {
  it('pauses a running job', async () => {
    je.getJob.mockReturnValue(runningJob);
    const out = await exec(pauseJobTool, { jobId: 'job-new' });
    expect(je.pauseJob).toHaveBeenCalledWith('job-new');
    expect(out).toMatchObject({ ok: true });
  });

  it('refuses a job that is not running, or does not exist', async () => {
    je.getJob.mockReturnValueOnce({ ...runningJob, state: 'Paused' }).mockReturnValueOnce(undefined);
    expect(await exec(pauseJobTool, { jobId: 'job-new' })).toMatchObject({ ok: false, error: expect.stringContaining('Paused') });
    expect(await exec(pauseJobTool, { jobId: 'job-x' })).toMatchObject({ ok: false, error: expect.stringContaining('No job') });
    expect(je.pauseJob).not.toHaveBeenCalled();
  });
});

describe('cancel_job, resume_job, resolve_job_overlap', () => {
  it("cancel_job passes the user's reason and reports progress", async () => {
    je.getJob.mockReturnValue({ ...runningJob, state: 'Cancelled', processed: 2 });
    const out = await exec(cancelJobTool, { jobId: 'job-new', reason: 'changed my mind' });
    expect(je.cancelJob).toHaveBeenCalledWith('job-new', 'Cancelled by user: changed my mind');
    expect(out).toMatchObject({ ok: true, processedBeforeCancel: 2, total: 4 });
  });

  it('resume_job passes the answer through', async () => {
    je.getJob.mockReturnValue(runningJob);
    await exec(resumeJobTool, { jobId: 'job-new', answer: 'Keep it' });
    expect(je.resumeJob).toHaveBeenCalledWith('job-new', 'Keep it');
  });

  it("turns the executor's errors into tool errors instead of throwing", async () => {
    const boom = () => {
      throw new Error('Job job-new is not paused');
    };
    je.resumeJob.mockImplementation(boom);
    je.cancelJob.mockImplementation(boom);
    je.resolveOverlap.mockImplementation(boom);

    for (const [tool, input] of [
      [resumeJobTool, { jobId: 'job-new' }],
      [cancelJobTool, { jobId: 'job-new' }],
      [resolveJobOverlapTool, { jobId: 'job-new', choice: 'abort' }],
    ] as const) {
      expect(await exec(tool, input)).toMatchObject({ ok: false, error: expect.stringContaining('not paused') });
    }
  });
});
