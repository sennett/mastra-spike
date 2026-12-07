// The chat agent's job tools, tested against the Job Executor's public interface (mocked), not its
// internals. The executor's own behaviour is covered in src/job-executor; the two together are
// covered end to end by integration-tests/.
//
// create_job: when the new job overlaps an active one, the tool asks the user itself (by suspending
// with the choices) and applies the answer when the run is resumed. Every side effect goes through
// the tool-call ledger, so a call replayed after crash recovery doesn't repeat it.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContextEntries } from '../../auth';

vi.mock('../../job-executor', () => ({
  OVERLAP_CHOICES: ['abort', 'replace', 'run-both'],
  createJob: vi.fn(),
  getJob: vi.fn(),
  listJobs: vi.fn(),
  pauseJob: vi.fn(),
  resumeJob: vi.fn(),
  cancelJob: vi.fn(),
  resolveOverlap: vi.fn(),
}));

import * as jobExecutor from '../../job-executor';
import { memoryToolCallLedger, type ToolCallLedger } from '../persistence';
import { INBOX_TRIAGE_INSTRUCTIONS } from '../../connectors';
import { createChatJobTools } from './job-tools';

const TENANT = 'tenant-1';

const je = vi.mocked(jobExecutor);
let ledger: ToolCallLedger;
let tools: ReturnType<typeof createChatJobTools>;

// Public job views as the interface returns them.
const runningJob = { id: 'job-new', tenantId: TENANT, state: 'Running', interrupt: null, events: [], runs: [] } as any;
const heldJob = {
  id: 'job-new',
  state: 'Paused',
  events: [],
  runs: [],
  interrupt: {
    kind: 'overlap',
    jobId: 'job-new',
    reason: '...',
    overlaps: [{ jobId: 'job-old', prompt: 'Triage my inbox', state: 'Running', conflicts: ['gmail:inbox (both write)'], pendingQuestion: null, why: 'Same goal' }],
  },
} as any;

const suspend = vi.fn(async (_payload: unknown) => {});
// The tenant of the chat turn, as the server's auth puts it in the request context.
const tenantCtx = (tenantId = TENANT) => ({ requestContext: new Map(tenantContextEntries(tenantId)) });
const agentCtx = (extra: Record<string, unknown> = {}) => ({ ...tenantCtx(), agent: { threadId: 'chat-1', toolCallId: 'call-1', suspend, ...extra } });
const resumeCtx = (jobId: string | undefined, choice: string) => agentCtx({ resumeData: { choice }, suspendPayload: jobId ? { jobId } : {} });
const exec = (tool: any, input: any, ctx: unknown = tenantCtx()) => tool.execute(input, ctx) as Promise<any>;

beforeEach(() => {
  for (const fn of Object.values(je)) if (typeof fn === 'function' && 'mockReset' in fn) (fn as any).mockReset();
  suspend.mockClear();
  ledger = memoryToolCallLedger();
  tools = createChatJobTools(ledger);
});

describe('create_job', () => {
  it("starts a job for the chat's tenant, with the inbox how-to as instructions and an idempotency key", async () => {
    je.createJob.mockResolvedValue(runningJob);
    je.getJob.mockResolvedValue(runningJob);

    const out = await exec(tools.create_job, { prompt: 'Triage my inbox' }, agentCtx());

    expect(je.createJob).toHaveBeenCalledWith({
      tenantId: TENANT,
      prompt: 'Triage my inbox',
      instructions: INBOX_TRIAGE_INSTRUCTIONS,
      idempotencyKey: 'create_job:call-1',
    });
    expect(je.getJob).toHaveBeenCalledWith(TENANT, 'job-new');
    expect(out).toMatchObject({ jobId: 'job-new', state: 'Running' });
    expect(suspend).not.toHaveBeenCalled();
  });

  it('creates the job once per tool call: a call replayed after crash recovery returns the same job', async () => {
    je.createJob.mockResolvedValue(runningJob);
    je.getJob.mockResolvedValue(runningJob);

    const first = await exec(tools.create_job, { prompt: 'Triage my inbox' }, agentCtx());
    const replay = await exec(tools.create_job, { prompt: 'Triage my inbox' }, agentCtx());

    expect(je.createJob).toHaveBeenCalledTimes(1);
    expect(replay).toEqual(first);
    expect(await ledger.get(TENANT, 'create_job:call-1')).toMatchObject({ status: 'succeeded', result: { jobId: 'job-new' } });
  });

  it('passes the same idempotency key again when replayed mid-call, so the Job Executor returns the same job', async () => {
    // The first call died while still running: its ledger entry is 'started', so the ledger runs the
    // call again. The Job Executor dedupes on the key (tested in executor.races.test.ts).
    await ledger.begin(TENANT, 'create_job:call-1', 'create_job');
    je.createJob.mockResolvedValue(runningJob);
    je.getJob.mockResolvedValue(runningJob);

    await exec(tools.create_job, { prompt: 'Triage my inbox' }, agentCtx());

    expect(je.createJob).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'create_job:call-1' }));
  });

  it('creates a new job for a different tool call', async () => {
    je.createJob.mockResolvedValue(runningJob);
    je.getJob.mockResolvedValue(runningJob);

    await exec(tools.create_job, { prompt: 'a' }, agentCtx());
    await exec(tools.create_job, { prompt: 'b' }, agentCtx({ toolCallId: 'call-2' }));

    expect(je.createJob).toHaveBeenCalledTimes(2);
  });

  describe('when the new job overlaps an active job', () => {
    it('asks the user itself, by suspending with the three choices', async () => {
      je.createJob.mockResolvedValue(heldJob);
      je.getJob.mockResolvedValue(heldJob);

      await exec(tools.create_job, { prompt: 'Clean up my email' }, agentCtx());

      expect(suspend).toHaveBeenCalledTimes(1);
      const payload = suspend.mock.calls[0][0] as any;
      expect(payload).toMatchObject({
        jobId: 'job-new',
        selectionMode: 'single_select',
        overlappingJobs: [{ jobId: 'job-old', state: 'Running', conflictsOn: ['gmail:inbox (both write)'], why: 'Same goal' }],
      });
      expect(payload.question).toContain('job-old');
      expect(payload.question).toContain('job-new has not started');
      expect(payload.options.map((o: any) => o.label)).toEqual(['abort', 'replace', 'run-both']);
    });

    it('asks again, without creating another job, when the call is replayed', async () => {
      je.createJob.mockResolvedValue(heldJob);
      je.getJob.mockResolvedValue(heldJob);

      await exec(tools.create_job, { prompt: 'Clean up my email' }, agentCtx());
      await exec(tools.create_job, { prompt: 'Clean up my email' }, agentCtx());

      expect(je.createJob).toHaveBeenCalledTimes(1);
      expect(suspend).toHaveBeenCalledTimes(2);
    });

    it('falls back to returning the choices when there is no agent run to suspend', async () => {
      je.createJob.mockResolvedValue(heldJob);
      je.getJob.mockResolvedValue(heldJob);

      const out = await exec(tools.create_job, { prompt: 'Clean up my email' }, tenantCtx());

      expect(out).toMatchObject({ needsUserConfirmation: true, overlappingJobs: [{ jobId: 'job-old' }] });
    });
  });

  describe("when resumed with the user's choice", () => {
    beforeEach(() => {
      je.getJob.mockResolvedValue(heldJob);
    });

    it.each([
      ['abort', { cancelled: ['job-new'], started: null }, ['job-new was not started', 'job-old carries on']],
      ['replace', { cancelled: ['job-old'], started: 'job-new' }, ['job-old cancelled', 'job-new has started']],
      ['run-both', { cancelled: [], started: 'job-new' }, ['job-new has started', 'alongside job-old']],
    ] as const)('%s: resolves the held job, creates no new one, and says the user already answered', async (choice, result, fragments) => {
      je.resolveOverlap.mockResolvedValue(result as any);

      const out = await exec(tools.create_job, { prompt: 'ignored on resume' }, resumeCtx('job-new', choice));

      expect(je.resolveOverlap).toHaveBeenCalledWith(TENANT, 'job-new', choice);
      expect(je.createJob).not.toHaveBeenCalled();
      expect(suspend).not.toHaveBeenCalled();
      expect(out).toMatchObject({ ok: true, userAlreadyAnswered: true, userChoice: choice, ...result });
      for (const f of fragments) expect(out.outcome).toContain(f);
      expect(out.outcome).toMatch(/Do not ask them again/);
    });

    it('applies the answer once: a replayed resume returns the first outcome', async () => {
      je.resolveOverlap.mockResolvedValue({ cancelled: [], started: 'job-new' } as any);

      const first = await exec(tools.create_job, { prompt: 'x' }, resumeCtx('job-new', 'run-both'));
      const replay = await exec(tools.create_job, { prompt: 'x' }, resumeCtx('job-new', 'run-both'));

      expect(je.resolveOverlap).toHaveBeenCalledTimes(1);
      expect(replay).toEqual(first);
    });

    it('reports an error, without throwing, when the held job was already resolved', async () => {
      je.resolveOverlap.mockRejectedValue(new Error('Job job-new is not waiting on an overlap decision'));

      const out = await exec(tools.create_job, { prompt: 'x' }, resumeCtx('job-new', 'run-both'));

      expect(out).toMatchObject({ ok: false, error: expect.stringContaining('not waiting on an overlap') });
    });

    it('reports an error when the suspended call did not record which job was held', async () => {
      const out = await exec(tools.create_job, { prompt: 'x' }, resumeCtx(undefined, 'abort'));

      expect(out).toMatchObject({ ok: false });
      expect(je.resolveOverlap).not.toHaveBeenCalled();
    });
  });
});

describe('list_jobs', () => {
  it("lists the latest page of the tenant's jobs, as summaries", async () => {
    const summary = { id: 'job-new', state: 'Running', interrupt: null };
    je.listJobs.mockResolvedValue([summary] as any);

    const out = await exec(tools.list_jobs, {});

    expect(je.listJobs).toHaveBeenCalledWith(TENANT, { limit: 20 });
    expect(out.jobs).toEqual([summary]);
  });
});

describe('pause_job', () => {
  it('pauses a running job', async () => {
    je.getJob.mockResolvedValue(runningJob);
    expect(await exec(tools.pause_job, { jobId: 'job-new' })).toMatchObject({ ok: true });
    expect(je.pauseJob).toHaveBeenCalledWith(TENANT, 'job-new');
  });

  it('refuses a job that is not running, or does not exist', async () => {
    je.getJob.mockResolvedValueOnce({ ...runningJob, state: 'Paused' }).mockResolvedValueOnce(undefined);
    expect(await exec(tools.pause_job, { jobId: 'job-new' })).toMatchObject({ ok: false, error: expect.stringContaining('Paused') });
    expect(await exec(tools.pause_job, { jobId: 'job-x' })).toMatchObject({ ok: false, error: expect.stringContaining('No job') });
    expect(je.pauseJob).not.toHaveBeenCalled();
  });
});

describe('cancel_job, resume_job, resolve_job_overlap', () => {
  it("cancel_job passes the user's reason", async () => {
    expect(await exec(tools.cancel_job, { jobId: 'job-new', reason: 'changed my mind' })).toMatchObject({ ok: true, state: 'Cancelled' });
    expect(je.cancelJob).toHaveBeenCalledWith(TENANT, 'job-new', 'Cancelled by user: changed my mind');
  });

  it('cancel_job replayed after crash recovery returns the first result instead of an "already cancelled" error', async () => {
    await exec(tools.cancel_job, { jobId: 'job-new' }, agentCtx());
    je.cancelJob.mockRejectedValue(new Error('Job job-new is already Cancelled'));
    expect(await exec(tools.cancel_job, { jobId: 'job-new' }, agentCtx())).toMatchObject({ ok: true });
    expect(je.cancelJob).toHaveBeenCalledTimes(1);
  });

  it('resume_job passes the answer through', async () => {
    je.getJob.mockResolvedValue(runningJob);
    await exec(tools.resume_job, { jobId: 'job-new', answer: 'Keep it' });
    expect(je.resumeJob).toHaveBeenCalledWith(TENANT, 'job-new', 'Keep it');
  });

  it("turns the executor's errors into tool errors instead of throwing", async () => {
    const boom = new Error('Job job-new is not paused');
    je.resumeJob.mockRejectedValue(boom);
    je.cancelJob.mockRejectedValue(boom);
    je.resolveOverlap.mockRejectedValue(boom);

    for (const [tool, input] of [
      [tools.resume_job, { jobId: 'job-new' }],
      [tools.cancel_job, { jobId: 'job-new' }],
      [tools.resolve_job_overlap, { jobId: 'job-new', choice: 'abort' }],
    ] as const) {
      expect(await exec(tool, input)).toMatchObject({ ok: false, error: expect.stringContaining('not paused') });
    }
  });
});

describe('the tenant', () => {
  it('comes from each chat turn, not from the tools', async () => {
    je.listJobs.mockResolvedValue([]);
    await exec(tools.list_jobs, {}, tenantCtx('tenant-a'));
    await exec(tools.list_jobs, {}, tenantCtx('tenant-b'));
    expect(je.listJobs.mock.calls.map(([tenantId]) => tenantId)).toEqual(['tenant-a', 'tenant-b']);

    je.getJob.mockResolvedValue(runningJob);
    await exec(tools.pause_job, { jobId: 'job-new' }, { ...tenantCtx('tenant-b'), agent: { toolCallId: 'call-9' } });
    expect(je.pauseJob).toHaveBeenCalledWith('tenant-b', 'job-new');
  });

  it("refuses to act for nobody: a turn without a tenant fails before touching the Job Executor", async () => {
    await expect(exec(tools.create_job, { prompt: 'Triage my inbox' }, { agent: { toolCallId: 'call-1', suspend } })).rejects.toThrow(/No tenant/);
    await expect(exec(tools.list_jobs, {}, {})).rejects.toThrow(/No tenant/);
    await expect(exec(tools.cancel_job, { jobId: 'job-new' }, {})).rejects.toThrow(/No tenant/);
    expect(je.createJob).not.toHaveBeenCalled();
    expect(je.cancelJob).not.toHaveBeenCalled();
  });
});
