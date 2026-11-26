// EMAIL-SPECIFIC: the inbox-triage job's work queue and tools.
//
// Everything here is tied to the inbox-triage job type: emails, totals, processed ids,
// `queueDrained`, connector tokens and the "needs a user decision" rule. It is kept apart from the
// generic executor suites on purpose, so it can be pulled out with the inbox job, or rewritten
// against a generic "job progress" concept that works for other job types.
//
// Tools are called directly with a fake agent context. Every test gets a fresh executor singleton
// (vi.resetModules) and a freshly seeded inbox, Drive digest and token store.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeJobAgent, fakeMastra, fakeOverlapAgent, setupExecutor } from './test-support/fakes';

vi.mock('./connectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./connectors')>()),
  latency: vi.fn(async () => {}),
}));

const TENANT = 'demo-tenant';
const TOTAL = 18;
const NEEDS_DECISION = 'msg-009'; // j.doe1987@mailbox.example: unknown sender, not bulk mail

async function loadInboxJob() {
  vi.resetModules();
  const { jobExecutor } = await import('./executor');
  const { jobTools } = await import('./tools');
  const connectors = await import('./connectors');
  // The mocked connectors module survives resetModules, so reset its in-memory state explicitly.
  connectors.gmail.reset(TENANT, 'all');
  connectors.drive.reset(TENANT);
  connectors.tokenStore.reset(TENANT);
  const jobAgent = fakeJobAgent(Object.keys(jobTools));
  jobExecutor.attach(fakeMastra({ inboxTriageAgent: jobAgent, overlapAgent: fakeOverlapAgent() }));

  const id = await jobExecutor.createJob({ prompt: 'Triage my inbox', tenantId: TENANT }, TOTAL);
  const job = jobExecutor.getJob(id)!;
  const suspend = vi.fn(async (_payload: unknown) => {});
  const ctx = (resumeData?: { answer: string }) => ({ agent: { threadId: id, suspend, resumeData } }) as any;
  const call = (name: keyof typeof jobTools, input: any, resumeData?: { answer: string }) =>
    (jobTools[name] as any).execute(input, ctx(resumeData)) as Promise<any>;

  // The payload of the nth suspend() call (Mastra passes extra arguments after it).
  const suspended = (n = 0) => suspend.mock.calls[n]?.[0];
  return { jobExecutor, jobTools, connectors, jobAgent, job, suspend, suspended, call };
}

describe('progress (recordProcessed)', () => {
  it('counts each item once and updates progress', async () => {
    const { executor, createJob } = setupExecutor();
    const job = await createJob(); // total 10

    executor.recordProcessed(job, 'a', 'did a');
    executor.recordProcessed(job, 'a', 'did a again');
    executor.recordProcessed(job, 'b', 'did b');

    expect(job.processedIds).toEqual(['a', 'b']);
    expect(job.processed).toBe(2);
    expect(job.progress).toBe(0.2);
    expect(job.events.filter((e) => e.type === 'progress')).toHaveLength(3);
  });

  it('caps progress at 1, and reports 0 when the total is unknown', async () => {
    const { executor } = setupExecutor();
    const over = executor.getJob(await executor.createJob({ prompt: 'x', tenantId: 'a' }, 1))!;
    const unknown = executor.getJob(await executor.createJob({ prompt: 'y', tenantId: 'b' }, 0))!;

    executor.recordProcessed(over, 'a', '');
    executor.recordProcessed(over, 'b', '');
    executor.recordProcessed(unknown, 'a', '');

    expect(over.progress).toBe(1);
    expect(unknown.progress).toBe(0);
  });

  it('resets the restart limit whenever progress is made', async () => {
    const { executor, createJob, jobAgent } = setupExecutor({ maxRestarts: 1 });
    const job = await createJob();

    // The model keeps stopping early, but processes an item each run: never fails.
    for (let i = 0; i < 5; i++) {
      executor.recordProcessed(job, `item-${i}`, '');
      await jobAgent.lastRun().finish();
      expect(job.state).toBe('Running');
    }
    // Two early stops in a row with no progress: fails.
    await jobAgent.lastRun().finish();
    await jobAgent.lastRun().finish();
    expect(job.state).toBe('Failed');
  });
});

describe('next_email', () => {
  let t: Awaited<ReturnType<typeof loadInboxJob>>;
  beforeEach(async () => {
    t = await loadInboxJob();
  });

  it('returns the next unprocessed email and how many remain', async () => {
    const out = await t.call('next_email', {});
    expect(out).toMatchObject({ done: false, email: { id: 'msg-001' }, remaining: TOTAL });

    await t.call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' });
    expect(await t.call('next_email', {})).toMatchObject({ email: { id: 'msg-002' }, remaining: TOTAL - 1 });
  });

  it.each([
    ['msg-001', 'a bulk sender (news@)', false],
    ['msg-002', 'a known domain (acme-corp)', false],
    [NEEDS_DECISION, 'an unknown, non-bulk sender', true],
  ])('flags %s from %s: requiresUserDecision=%s', async (id, _label, expected) => {
    const ids = Number(id.slice(4)) - 1;
    for (let i = 1; i <= ids; i++) {
      await t.call('process_email', { emailId: `msg-${String(i).padStart(3, '0')}`, action: 'archive', summary: 's' });
    }
    const out = await t.call('next_email', {});
    expect(out.email.id).toBe(id);
    expect(out.requiresUserDecision).toBe(expected);
  });

  it('marks the queue drained and returns the facts for the summary when the inbox is done', async () => {
    t.connectors.tokenStore.grant(TENANT, 'drive');
    // The user answered a clarification earlier in the job.
    await t.jobAgent.lastRun().suspend({ kind: 'clarification', scope: NEEDS_DECISION, reason: 'Keep?' }, 'run-1');
    t.jobExecutor.resumeJob(t.job.id, 'Keep it, that is my contractor.');

    for (let i = 1; i <= TOTAL; i++) {
      const action = i <= 3 ? 'keep' : 'archive';
      await t.call('process_email', { emailId: `msg-${String(i).padStart(3, '0')}`, action, summary: 's' });
    }
    const out = await t.call('next_email', {});

    expect(t.job.queueDrained).toBe(true);
    expect(out).toMatchObject({ done: true, processed: TOTAL, archivedCount: 15, keptCount: 3 });
    expect(out.kept).toHaveLength(3);
    expect(out.kept[0]).toContain('news@techweekly.example');
    expect(out.archived).toHaveLength(15);
    expect(out.userDecisions).toEqual(['Keep it, that is my contractor.']);
  });

  it('lets the job complete only once the queue is drained', async () => {
    for (let i = 1; i <= TOTAL; i++) {
      await t.call('process_email', { emailId: `msg-${String(i).padStart(3, '0')}`, action: 'archive', summary: 's' });
    }
    await t.jobAgent.lastRun().finish(); // stopped before calling next_email: not drained yet
    expect(t.job.state).toBe('Running');

    await t.call('next_email', {});
    await t.jobAgent.lastRun().finish({ text: 'Triaged 18 emails.' });
    expect(t.job.state).toBe('Completed');
    expect(t.job.result).toBe('Triaged 18 emails.');
  });
});

describe('process_email', () => {
  let t: Awaited<ReturnType<typeof loadInboxJob>>;
  beforeEach(async () => {
    t = await loadInboxJob();
  });

  it('archive: archives the email in Gmail and records it', async () => {
    const out = await t.call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' });

    expect(out).toEqual({ ok: true, processed: 1, total: TOTAL });
    expect(t.connectors.gmail.get(TENANT, 'msg-001')!.archived).toBe(true);
    expect(t.job.processedIds).toEqual(['msg-001']);
  });

  it("keep: leaves the email in the inbox and adds its summary to the Drive digest", async () => {
    t.connectors.tokenStore.grant(TENANT, 'drive');

    await t.call('process_email', { emailId: 'msg-002', action: 'keep', summary: 'Review the Q3 doc.' });

    expect(t.connectors.gmail.get(TENANT, 'msg-002')!.archived).toBe(false);
    expect(t.connectors.drive.digest(TENANT)).toEqual([expect.stringContaining('Review the Q3 doc.')]);
  });

  it('keep without a Drive token: suspends for permission and changes nothing', async () => {
    // Drive is not connected by default.
    await t.call('process_email', { emailId: 'msg-002', action: 'keep', summary: 's' });

    expect(t.suspended()).toMatchObject({ kind: 'permission', connector: 'drive', tool: 'process_email' });
    expect(t.connectors.drive.digest(TENANT)).toEqual([]);
    expect(t.job.processed).toBe(0);
  });

  it('archive without a Gmail token: suspends for permission', async () => {
    t.connectors.tokenStore.revoke(TENANT, 'gmail');

    await t.call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' });

    expect(t.suspended()).toMatchObject({ kind: 'permission', connector: 'gmail' });
    expect(t.connectors.gmail.get(TENANT, 'msg-001')!.archived).toBe(false);
  });

  it('does not write if the job was cancelled while the tool was sleeping', async () => {
    vi.mocked(t.connectors.latency).mockImplementationOnce(async () => {
      t.jobExecutor.cancelJob(t.job.id); // cancelled during the simulated API call
    });

    await expect(t.call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' })).rejects.toThrow(/cancelled/);

    expect(t.connectors.gmail.get(TENANT, 'msg-001')!.archived).toBe(false);
    expect(t.job.processed).toBe(0);
  });

  it('sleeps for the tenant it is working for', async () => {
    await t.call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' });
    expect(t.connectors.latency).toHaveBeenLastCalledWith(TENANT);
  });

  it('rejects an unknown email id', async () => {
    const out = await t.call('process_email', { emailId: 'msg-999', action: 'archive', summary: 's' });
    expect(out).toEqual({ ok: false, error: 'No email with id msg-999' });
  });
});

describe('tool gates', () => {
  let t: Awaited<ReturnType<typeof loadInboxJob>>;
  beforeEach(async () => {
    t = await loadInboxJob();
  });

  it('refuses to touch a connector for a cancelled job', async () => {
    t.jobExecutor.cancelJob(t.job.id);
    await expect(t.call('next_email', {})).rejects.toThrow(/cancelled/);
  });

  it('suspends for a pause request before checking tokens', async () => {
    t.connectors.tokenStore.revoke(TENANT, 'gmail');
    t.jobExecutor.pauseJob(t.job.id);

    await t.call('next_email', {});

    expect(t.suspend).toHaveBeenCalledTimes(1);
    expect(t.suspended()).toMatchObject({ kind: 'paused' });
  });

  it('refuses to run outside a job', async () => {
    const tool = t.jobTools.next_email as any;
    await expect(tool.execute({}, { agent: { threadId: 'some-chat-thread', suspend: vi.fn() } })).rejects.toThrow(/only run inside a job/);
  });
});

describe('ask_clarification', () => {
  let t: Awaited<ReturnType<typeof loadInboxJob>>;
  beforeEach(async () => {
    t = await loadInboxJob();
  });

  it('suspends with the email as the scope and the question as the reason', async () => {
    await t.call('ask_clarification', { emailId: NEEDS_DECISION, question: 'Keep this one?' });

    expect(t.suspended()).toEqual({
      kind: 'clarification',
      scope: `${NEEDS_DECISION}: "Re: the thing" from j.doe1987@mailbox.example`,
      reason: 'Keep this one?',
    });
  });

  it("returns the user's answer when resumed", async () => {
    const out = await t.call('ask_clarification', { emailId: NEEDS_DECISION, question: 'Keep?' }, { answer: 'Keep it' });

    expect(out).toEqual({ emailId: NEEDS_DECISION, answer: 'Keep it' });
    expect(t.suspend).not.toHaveBeenCalled();
  });

  it.each([
    ['an email that does not exist', 'msg-999', /not an unprocessed inbox email/],
    ['an email that does not need a decision', 'msg-002', /does not need a user decision/],
  ])('rejects %s', async (_label, emailId, error) => {
    const out = await t.call('ask_clarification', { emailId, question: '?' });
    expect(out.error).toMatch(error);
    expect(t.suspend).not.toHaveBeenCalled();
  });

  it('rejects an email that was already processed', async () => {
    await t.call('process_email', { emailId: NEEDS_DECISION, action: 'archive', summary: 's' });

    const out = await t.call('ask_clarification', { emailId: NEEDS_DECISION, question: '?' });

    expect(out.error).toMatch(/not an unprocessed inbox email/);
  });
});
