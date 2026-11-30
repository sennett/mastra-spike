// Behaviour every ConnectorsStore must have. Run against the in-memory store (in-memory.test.ts, offline)
// and the Postgres store (postgres.db.test.ts, `npm run test:db`), so the two can't drift apart.
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_INBOX_IDS, DEFAULT_LATENCY_MS } from '../fixtures';
import type { ConnectorsStore } from './istore';

export function connectorsStoreContract(name: string, makeStore: () => ConnectorsStore) {
  describe(`ConnectorsStore contract: ${name}`, () => {
    let store: ConnectorsStore;
    let tenant: string;
    beforeEach(() => {
      store = makeStore();
      tenant = `t-${randomUUID()}`; // a fresh tenant per test, so nothing needs cleaning up
    });

    describe('seeding', () => {
      it('seeds a new tenant with the defaults on first use', async () => {
        const state = await store.state(tenant);
        expect(state.emails.map((e) => e.id)).toEqual(DEFAULT_INBOX_IDS);
        expect(state.toolLatencyMs).toBe(DEFAULT_LATENCY_MS);
        expect(state.tokens).toEqual({ gmail: true, drive: false });
        expect(state.digest).toEqual([]);
      });

      it('reset seeds exactly the requested emails and latency, and wipes earlier state', async () => {
        await store.keep(tenant, 'msg-002', 'line', 'k1');
        await store.setToken(tenant, 'drive', true);

        await store.reset(tenant, { emails: ['msg-017', 'msg-001'], latencyMs: 0 });

        const state = await store.state(tenant);
        expect(state.emails.map((e) => e.id)).toEqual(['msg-001', 'msg-017']);
        expect(state.toolLatencyMs).toBe(0);
        expect(state.digest).toEqual([]);
        expect(state.tokens.drive).toBe(false);
      });

      it("reset with 'all' seeds all 18 emails", async () => {
        await store.reset(tenant, { emails: 'all' });
        expect((await store.state(tenant)).emails).toHaveLength(18);
      });

      it('reset rejects unknown ids without changing anything', async () => {
        await store.reset(tenant, { emails: ['msg-001'] });
        await expect(store.reset(tenant, { emails: ['msg-999'] })).rejects.toThrow(/msg-999/);
        expect((await store.state(tenant)).emails.map((e) => e.id)).toEqual(['msg-001']);
      });

      it('seeds a new tenant once when two first uses race', async () => {
        const results = await Promise.allSettled([store.hasToken(tenant, 'gmail'), store.nextUnhandled(tenant), store.state(tenant)]);
        expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
        expect((await store.state(tenant)).emails.map((e) => e.id)).toEqual(DEFAULT_INBOX_IDS);
      });

      it('keeps tenants separate', async () => {
        const other = `t-${randomUUID()}`;
        await store.reset(tenant, { emails: ['msg-001'] });
        await store.reset(other, { emails: 'all' });
        expect((await store.state(tenant)).emails).toHaveLength(1);
      });
    });

    describe('the inbox as a queue', () => {
      beforeEach(async () => {
        await store.reset(tenant, { emails: ['msg-001', 'msg-002', 'msg-003'] });
      });

      it('returns the first unhandled email and how many remain', async () => {
        expect(await store.nextUnhandled(tenant)).toMatchObject({ email: { id: 'msg-001', from: 'news@techweekly.example' }, remaining: 3 });
      });

      it('skips archived emails and emails kept in the digest', async () => {
        await store.archive(tenant, 'msg-001');
        await store.keep(tenant, 'msg-002', 'kept', 'k2');
        expect(await store.nextUnhandled(tenant)).toMatchObject({ email: { id: 'msg-003' }, remaining: 1 });
      });

      it('returns null once every email is handled', async () => {
        for (const id of ['msg-001', 'msg-002', 'msg-003']) await store.archive(tenant, id);
        expect(await store.nextUnhandled(tenant)).toBeNull();
      });

      it('says whether one email has been handled, and summarises the inbox', async () => {
        await store.archive(tenant, 'msg-001');
        await store.keep(tenant, 'msg-002', 'kept line', 'k2');
        expect(await store.getEmail(tenant, 'msg-001')).toMatchObject({ archived: true, kept: false });
        expect(await store.getEmail(tenant, 'msg-002')).toMatchObject({ archived: false, kept: true, from: 'sam@acme-corp.example' });
        expect(await store.getEmail(tenant, 'msg-003')).toMatchObject({ archived: false, kept: false });
        expect(await store.summary(tenant)).toEqual({ archivedCount: 1, keptCount: 1, digest: ['kept line'] });
      });

      it('reports archived and kept emails in its state', async () => {
        await store.archive(tenant, 'msg-001');
        await store.keep(tenant, 'msg-002', 'kept line', 'k2');
        const state = await store.state(tenant);
        expect(state.emails).toEqual([
          { id: 'msg-001', archived: true, kept: false },
          { id: 'msg-002', archived: false, kept: true },
          { id: 'msg-003', archived: false, kept: false },
        ]);
        expect(state.digest).toEqual(['kept line']);
      });
    });

    describe('safe to repeat', () => {
      beforeEach(async () => {
        await store.reset(tenant, { emails: ['msg-001', 'msg-002'] });
      });

      it('adds a digest line only once per idempotency key', async () => {
        await store.keep(tenant, 'msg-002', 'line', 'same-key');
        await store.keep(tenant, 'msg-002', 'line', 'same-key');
        expect((await store.state(tenant)).digest).toEqual(['line']);
      });

      it("scopes idempotency keys to the tenant: one tenant's key never blocks another's line", async () => {
        const other = `t-${randomUUID()}`;
        await store.reset(other, { emails: ['msg-002'] });
        await store.keep(tenant, 'msg-002', 'mine', 'shared-key');
        await store.keep(other, 'msg-002', 'theirs', 'shared-key');
        expect((await store.state(tenant)).digest).toEqual(['mine']);
        expect((await store.state(other)).digest).toEqual(['theirs']);
      });

      it('archiving twice is harmless', async () => {
        await store.archive(tenant, 'msg-001');
        await store.archive(tenant, 'msg-001');
        expect((await store.getEmail(tenant, 'msg-001'))!.archived).toBe(true);
      });
    });

    it('grants and revokes tokens', async () => {
      await store.setToken(tenant, 'drive', true);
      await store.setToken(tenant, 'gmail', false);
      expect(await store.hasToken(tenant, 'drive')).toBe(true);
      expect(await store.hasToken(tenant, 'gmail')).toBe(false);
    });
  });
}
