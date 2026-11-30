// Behaviour every ToolCallLedger must have, and once() on top of it. Run in memory (ledger.test.ts) and
// against Postgres (ledger.db.test.ts, `npm run test:db`).
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { once, type ToolCallLedger } from './ledger';

export function ledgerContract(name: string, makeLedger: () => ToolCallLedger) {
  describe(`ToolCallLedger contract: ${name}`, () => {
    let ledger: ToolCallLedger;
    let tenant: string;
    const key = () => `test:${randomUUID()}`; // fresh keys and tenants per test, so nothing needs cleaning up
    beforeEach(() => {
      ledger = makeLedger();
      tenant = `t-${randomUUID()}`;
    });

    it('begin records a new call and returns nothing; a second begin returns the entry', async () => {
      const k = key();
      expect(await ledger.begin(tenant, k, 'create_job')).toBeUndefined();
      expect(await ledger.begin(tenant, k, 'create_job')).toMatchObject({ tenantId: tenant, key: k, tool: 'create_job', status: 'started' });
    });

    it('finish stores the status and result', async () => {
      const k = key();
      await ledger.begin(tenant, k, 'create_job');
      await ledger.finish(tenant, k, 'succeeded', { jobId: 'job-1', nested: { ok: true } });
      expect(await ledger.get(tenant, k)).toMatchObject({ status: 'succeeded', result: { jobId: 'job-1', nested: { ok: true } } });
    });

    it('keeps tenants apart: the same key in two tenants is two separate entries', async () => {
      const k = key();
      const other = `t-${randomUUID()}`;
      await ledger.begin(tenant, k, 'create_job');
      await ledger.finish(tenant, k, 'succeeded', { jobId: 'mine' });

      expect(await ledger.get(other, k)).toBeUndefined();
      expect(await ledger.begin(other, k, 'create_job')).toBeUndefined();
      await ledger.finish(other, k, 'succeeded', { jobId: 'theirs' });
      expect((await ledger.get(tenant, k))!.result).toEqual({ jobId: 'mine' });
      expect((await ledger.get(other, k))!.result).toEqual({ jobId: 'theirs' });
    });

    describe('once()', () => {
      it('runs the side effect once per key, and returns the first result on a repeat', async () => {
        const k = key();
        const fn = vi.fn(async () => ({ jobId: 'job-1' }));
        expect(await once(ledger, tenant, k, 'create_job', fn)).toEqual({ jobId: 'job-1' });
        expect(await once(ledger, tenant, k, 'create_job', fn)).toEqual({ jobId: 'job-1' });
        expect(fn).toHaveBeenCalledTimes(1);
      });

      it('runs again when the earlier attempt failed', async () => {
        const k = key();
        await expect(once(ledger, tenant, k, 't', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
        expect(await ledger.get(tenant, k)).toMatchObject({ status: 'failed' });
        expect(await once(ledger, tenant, k, 't', async () => 'second try')).toBe('second try');
      });

      it('runs again when the earlier attempt started but never finished (the process died)', async () => {
        const k = key();
        await ledger.begin(tenant, k, 't');
        expect(await once(ledger, tenant, k, 't', async () => 'after crash')).toBe('after crash');
      });

      it('runs every time when there is no key (no agent tool call)', async () => {
        const fn = vi.fn(async () => 1);
        await once(ledger, tenant, undefined, 't', fn);
        await once(ledger, tenant, undefined, 't', fn);
        expect(fn).toHaveBeenCalledTimes(2);
      });
    });
  });
}
