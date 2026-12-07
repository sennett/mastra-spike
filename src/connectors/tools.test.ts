// The connector tools, run against the in-memory store with a fake agent context. They know nothing
// about jobs: the tenant comes from the run's request context.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContextEntries } from '../auth';
import { memoryConnectorsStore, type ConnectorsStore } from './persistence';
import { createConnectorTools } from './tools';

const TENANT = 'tenant-1';
const NEEDS_DECISION = 'msg-009'; // j.doe1987@mailbox.example: unknown sender, not bulk mail

let store: ConnectorsStore;
let tools: ReturnType<typeof createConnectorTools>;
let suspend: ReturnType<typeof vi.fn>;

const ctx = (extra: { toolCallId?: string; abortSignal?: AbortSignal; tenantId?: string | null } = {}) => ({
  requestContext: new Map(extra.tenantId === null ? [] : tenantContextEntries(extra.tenantId ?? TENANT)),
  abortSignal: extra.abortSignal,
  agent: { toolCallId: extra.toolCallId ?? 'call-1', suspend },
});
const call = (name: keyof typeof tools, input: any, extra?: Parameters<typeof ctx>[0]) =>
  (tools[name] as any).execute(input, ctx(extra)) as Promise<any>;

beforeEach(async () => {
  store = memoryConnectorsStore();
  await store.reset(TENANT, { emails: ['msg-001', 'msg-002', NEEDS_DECISION], latencyMs: 0 });
  tools = createConnectorTools(store);
  suspend = vi.fn(async () => {});
});

describe('next_email', () => {
  it('returns the next unhandled email and how many remain', async () => {
    expect(await call('next_email', {})).toMatchObject({ done: false, email: { id: 'msg-001' }, remaining: 3 });
    await call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' });
    expect(await call('next_email', {})).toMatchObject({ email: { id: 'msg-002' }, remaining: 2 });
  });

  it.each([
    ['msg-001', 'a bulk sender (news@)', false],
    ['msg-002', 'a known domain (acme-corp)', false],
    [NEEDS_DECISION, 'an unknown, non-bulk sender', true],
  ])('flags %s from %s: requiresUserDecision=%s', async (id, _label, expected) => {
    for (const earlier of ['msg-001', 'msg-002', NEEDS_DECISION]) {
      if (earlier === id) break;
      await call('process_email', { emailId: earlier, action: 'archive', summary: 's' });
    }
    const out = await call('next_email', {});
    expect(out.email.id).toBe(id);
    expect(out.requiresUserDecision).toBe(expected);
  });

  it('says done, with a summary of the inbox, once every email is handled', async () => {
    await store.setToken(TENANT, 'drive', true);
    await call('process_email', { emailId: 'msg-001', action: 'archive', summary: 'a newsletter' });
    await call('process_email', { emailId: 'msg-002', action: 'keep', summary: 'Review the Q3 doc.' });
    await call('process_email', { emailId: NEEDS_DECISION, action: 'archive', summary: 's' });

    const out = await call('next_email', {});

    expect(out).toMatchObject({ done: true, archivedCount: 2, keptCount: 1 });
    expect(out.note).toMatch(/task is finished/);
    expect(out.keptDigest).toEqual([expect.stringContaining('Review the Q3 doc.')]);
  });
});

describe('process_email', () => {
  it('archive: archives the email in Gmail', async () => {
    expect(await call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' })).toMatchObject({ ok: true, action: 'archive' });
    expect((await store.getEmail(TENANT, 'msg-001'))!.archived).toBe(true);
  });

  it('keep: leaves the email in the inbox and adds its summary to the Drive digest', async () => {
    await store.setToken(TENANT, 'drive', true);
    await call('process_email', { emailId: 'msg-002', action: 'keep', summary: 'Review the Q3 doc.' });
    expect((await store.getEmail(TENANT, 'msg-002'))!.archived).toBe(false);
    expect((await store.state(TENANT)).digest).toEqual([expect.stringContaining('Review the Q3 doc.')]);
  });

  it('keep is safe to repeat: the same tool call (e.g. after crash recovery) adds the line once', async () => {
    await store.setToken(TENANT, 'drive', true);
    const input = { emailId: 'msg-002', action: 'keep', summary: 'Review the Q3 doc.' };
    await call('process_email', input, { toolCallId: 'call-42' });
    await call('process_email', input, { toolCallId: 'call-42' });
    expect((await store.state(TENANT)).digest).toHaveLength(1);
  });

  it('keeps an email only once, even from a different tool call (e.g. the model repeats itself after recovery)', async () => {
    await store.setToken(TENANT, 'drive', true);
    const input = { emailId: 'msg-002', action: 'keep', summary: 'Review the Q3 doc.' };
    await call('process_email', input, { toolCallId: 'call-1' });
    const again = await call('process_email', input, { toolCallId: 'call-2' });

    expect((await store.state(TENANT)).digest).toHaveLength(1);
    expect(again).toMatchObject({ ok: true, alreadyHandled: true });
  });

  it('does nothing to an email that was already handled, and says so', async () => {
    await call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' });
    await store.setToken(TENANT, 'drive', true);

    const out = await call('process_email', { emailId: 'msg-001', action: 'keep', summary: 's' });

    expect(out).toMatchObject({ ok: true, alreadyHandled: true });
    expect((await store.state(TENANT)).digest).toEqual([]);
  });

  it('keep without a Drive token: suspends for permission and changes nothing', async () => {
    await call('process_email', { emailId: 'msg-002', action: 'keep', summary: 's' });
    expect(suspend.mock.calls[0][0]).toMatchObject({ kind: 'permission', connector: 'drive', tool: 'process_email' });
    expect((await store.state(TENANT)).digest).toEqual([]);
  });

  it('archive without a Gmail token: suspends for permission', async () => {
    await store.setToken(TENANT, 'gmail', false);
    await call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' });
    expect(suspend.mock.calls[0][0]).toMatchObject({ kind: 'permission', connector: 'gmail' });
    expect((await store.getEmail(TENANT, 'msg-001'))!.archived).toBe(false);
  });

  it('does not write if the run was stopped while the tool was sleeping', async () => {
    await store.reset(TENANT, { emails: ['msg-001'], latencyMs: 50 });
    const abort = new AbortController();
    const pending = call('process_email', { emailId: 'msg-001', action: 'archive', summary: 's' }, { abortSignal: abort.signal });
    abort.abort();

    await expect(pending).rejects.toThrow(/stopped/);
    expect((await store.getEmail(TENANT, 'msg-001'))!.archived).toBe(false);
  });

  it('rejects an unknown email id', async () => {
    expect(await call('process_email', { emailId: 'msg-999', action: 'archive', summary: 's' })).toEqual({ ok: false, error: 'No email with id msg-999' });
  });
});

it('refuses to run without a tenant in the request context', async () => {
  await expect(call('next_email', {}, { tenantId: null })).rejects.toThrow(/No tenant/);
});
