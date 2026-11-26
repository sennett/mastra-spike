// Behaviour every ToolCallLedger must have, and once() on top of it. Run in memory (ledger.test.ts)
// and against Postgres (ledger.db.test.ts, `npm run test:db`).
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { once, type ToolCallLedger } from './ledger';

export function ledgerContract(name: string, makeLedger: () => ToolCallLedger) {
  describe(`ToolCallLedger contract: ${name}`, () => {
    let ledger: ToolCallLedger;
    const key = () => `test:${randomUUID()}`; // fresh keys per test, so nothing needs cleaning up
    beforeEach(() => {
      ledger = makeLedger();
    });

    it('begin records a new call and returns nothing; a second begin returns the entry', async () => {
      const k = key();
      expect(await ledger.begin(k, 'create_job')).toBeUndefined();
      expect(await ledger.begin(k, 'create_job')).toMatchObject({ key: k, tool: 'create_job', status: 'started' });
    });

    it('finish stores the status and result', async () => {
      const k = key();
      await ledger.begin(k, 'create_job');
      await ledger.finish(k, 'succeeded', { jobId: 'job-1', nested: { ok: true } });
      expect(await ledger.get(k)).toMatchObject({ status: 'succeeded', result: { jobId: 'job-1', nested: { ok: true } } });
    });

    describe('once()', () => {
      it('runs the side effect once per key, and returns the first result on a repeat', async () => {
        const k = key();
        const fn = vi.fn(async () => ({ jobId: 'job-1' }));
        expect(await once(ledger, k, 'create_job', fn)).toEqual({ jobId: 'job-1' });
        expect(await once(ledger, k, 'create_job', fn)).toEqual({ jobId: 'job-1' });
        expect(fn).toHaveBeenCalledTimes(1);
      });

      it('runs again when the earlier attempt failed', async () => {
        const k = key();
        await expect(once(ledger, k, 't', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
        expect(await ledger.get(k)).toMatchObject({ status: 'failed' });
        expect(await once(ledger, k, 't', async () => 'second try')).toBe('second try');
      });

      it('runs again when the earlier attempt started but never finished (the process died)', async () => {
        const k = key();
        await ledger.begin(k, 't');
        expect(await once(ledger, k, 't', async () => 'after crash')).toBe('after crash');
      });

      it('runs every time when there is no key (no agent tool call)', async () => {
        const fn = vi.fn(async () => 1);
        await once(ledger, undefined, 't', fn);
        await once(ledger, undefined, 't', fn);
        expect(fn).toHaveBeenCalledTimes(2);
      });
    });
  });
}
