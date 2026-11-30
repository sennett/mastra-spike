// Idempotency ledger for the chat agent's tools. The chat agent is durable: after a crash its run is
// recovered from the last checkpoint, and a tool call whose result wasn't saved runs again with the
// same toolCallId. once() makes that repeat return the first call's result instead of repeating the
// side effect (e.g. creating a second job).
//
// One interface, two implementations: Postgres (interface_multi_chat.tool_calls) for the app, in
// memory for unit tests.
import type { ChatDb } from './postgres';

export type ToolCallStatus = 'started' | 'succeeded' | 'failed';
export interface ToolCallEntry {
  tenantId: string;
  key: string;
  tool: string;
  status: ToolCallStatus;
  result: unknown;
}

// Every entry belongs to a tenant: the same key in two tenants is two separate entries.
export interface ToolCallLedger {
  // Records that the call started, unless an entry already exists. Returns the existing entry, if any.
  begin(tenantId: string, key: string, tool: string): Promise<ToolCallEntry | undefined>;
  finish(tenantId: string, key: string, status: 'succeeded' | 'failed', result: unknown): Promise<void>;
  get(tenantId: string, key: string): Promise<ToolCallEntry | undefined>;
}

// Runs fn once per key. A repeat of a call that succeeded returns the stored result. A repeat of
// one that started but never finished (the process died mid-call) runs fn again: without a key the
// other system understands, there's no way to know whether the side effect happened.
export async function once<T>(ledger: ToolCallLedger, tenantId: string, key: string | undefined, tool: string, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  const existing = await ledger.begin(tenantId, key, tool);
  if (existing?.status === 'succeeded') return existing.result as T;
  try {
    const result = await fn();
    await ledger.finish(tenantId, key, 'succeeded', result);
    return result;
  } catch (e) {
    await ledger.finish(tenantId, key, 'failed', { error: (e as Error)?.message ?? String(e) });
    throw e;
  }
}

export function memoryToolCallLedger(): ToolCallLedger {
  const entries = new Map<string, ToolCallEntry>();
  const id = (tenantId: string, key: string) => `${tenantId}\u0000${key}`;
  return {
    begin: async (tenantId, key, tool) => {
      const existing = entries.get(id(tenantId, key));
      if (existing) return structuredClone(existing);
      entries.set(id(tenantId, key), { tenantId, key, tool, status: 'started', result: null });
      return undefined;
    },
    finish: async (tenantId, key, status, result) => {
      const e = entries.get(id(tenantId, key));
      if (e) Object.assign(e, { status, result: structuredClone(result) });
    },
    get: async (tenantId, key) => {
      const e = entries.get(id(tenantId, key));
      return e && structuredClone(e);
    },
  };
}

export function pgToolCallLedger(db: ChatDb): ToolCallLedger {
  const toEntry = (r: { tenant_id: string; idempotency_key: string; tool: string; status: string; result: unknown }): ToolCallEntry => ({
    tenantId: r.tenant_id,
    key: r.idempotency_key,
    tool: r.tool,
    status: r.status as ToolCallStatus,
    result: r.result ?? null,
  });
  return {
    begin: async (tenantId, key, tool) => {
      const inserted = await db
        .insertInto('tool_calls')
        .values({ tenant_id: tenantId, idempotency_key: key, tool, status: 'started', result: null })
        .onConflict((oc) => oc.columns(['tenant_id', 'idempotency_key']).doNothing())
        .returning('idempotency_key')
        .executeTakeFirst();
      if (inserted) return undefined;
      const r = await db.selectFrom('tool_calls').selectAll().where('tenant_id', '=', tenantId).where('idempotency_key', '=', key).executeTakeFirstOrThrow();
      return toEntry(r);
    },
    finish: async (tenantId, key, status, result) => {
      await db
        .updateTable('tool_calls')
        .set({ status, result: JSON.stringify(result ?? null), updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('idempotency_key', '=', key)
        .execute();
    },
    get: async (tenantId, key) => {
      const r = await db.selectFrom('tool_calls').selectAll().where('tenant_id', '=', tenantId).where('idempotency_key', '=', key).executeTakeFirst();
      return r && toEntry(r);
    },
  };
}
