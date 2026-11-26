// EMAIL-SPECIFIC: the simulated connectors behind the inbox-triage job, and how tests and manual
// runs configure them (which emails are in the inbox, how long each tool call sleeps).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_INBOX_IDS, DEFAULT_LATENCY_MS, gmail, latency, simulation } from './connectors';

const T = 'tenant-x';

beforeEach(() => {
  gmail.reset(T);
  simulation.reset(T);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('inbox fixtures', () => {
  it('seeds 10 emails by default, including both that need a user decision', () => {
    const ids = gmail.all(T).map((e) => e.id);

    expect(ids).toHaveLength(10);
    expect(ids).toEqual(DEFAULT_INBOX_IDS);
    expect(ids).toContain('msg-009');
    expect(ids).toContain('msg-017');
  });

  it('seeds exactly the requested emails, keeping their ids, in inbox order', () => {
    gmail.reset(T, ['msg-017', 'msg-001', 'msg-009']);

    expect(gmail.all(T).map((e) => e.id)).toEqual(['msg-001', 'msg-009', 'msg-017']);
    expect(gmail.get(T, 'msg-009')!.from).toBe('j.doe1987@mailbox.example');
    expect(gmail.listInbox(T)).toHaveLength(3);
  });

  it("seeds all 18 emails with 'all'", () => {
    gmail.reset(T, 'all');
    expect(gmail.all(T)).toHaveLength(18);
  });

  it('rejects unknown email ids', () => {
    expect(() => gmail.reset(T, ['msg-001', 'msg-999'])).toThrow(/msg-999/);
  });

  it('rejects an empty inbox', () => {
    expect(() => gmail.reset(T, [])).toThrow();
  });

  it('keeps tenants separate', () => {
    gmail.reset(T, ['msg-001']);
    gmail.reset('other', 'all');
    expect(gmail.all(T)).toHaveLength(1);
  });
});

describe('tool sleep (simulated latency)', () => {
  it('sleeps 20 seconds per call by default, to make manual jobs long without using tokens', () => {
    expect(DEFAULT_LATENCY_MS).toBe(20_000);
    expect(simulation.latencyMs(T)).toBe(20_000);
  });

  it('can be configured per tenant', async () => {
    vi.useFakeTimers();
    simulation.configure(T, { latencyMs: 500 });
    let done = false;
    void latency(T).then(() => (done = true));

    await vi.advanceTimersByTimeAsync(499);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(simulation.latencyMs('other')).toBe(20_000);
  });

  it('does not wait at all when set to 0', async () => {
    simulation.configure(T, { latencyMs: 0 });
    vi.useFakeTimers();
    let done = false;
    void latency(T).then(() => (done = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(done).toBe(true);
  });

  it('goes back to the default on reset', () => {
    simulation.configure(T, { latencyMs: 0 });
    simulation.reset(T);
    expect(simulation.latencyMs(T)).toBe(20_000);
  });
});
