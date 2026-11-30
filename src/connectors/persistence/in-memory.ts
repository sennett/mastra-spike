// The in-memory ConnectorsStore, for unit tests. Data storage only: not to be confused with agent memory.
import { DEFAULT_GRANTS, DEFAULT_LATENCY_MS, seedEmails, type ConnectorName, type Email, type InboxSpec } from '../fixtures';
import type { ConnectorsStore } from './istore';

export function memoryConnectorsStore(): ConnectorsStore {
  type Tenant = { emails: Email[]; digest: Array<{ emailId: string; line: string; key: string }>; tokens: Record<ConnectorName, boolean>; latencyMs: number };
  const tenants = new Map<string, Tenant>();
  const seed = (tenantId: string, options: { emails?: InboxSpec; latencyMs?: number } = {}) => {
    const t: Tenant = {
      emails: seedEmails(options.emails),
      digest: [],
      tokens: { ...DEFAULT_GRANTS },
      latencyMs: Math.max(0, options.latencyMs ?? DEFAULT_LATENCY_MS),
    };
    tenants.set(tenantId, t);
    return t;
  };
  const get = (tenantId: string) => tenants.get(tenantId) ?? seed(tenantId);
  const kept = (t: Tenant, id: string) => t.digest.some((d) => d.emailId === id);

  return {
    reset: async (tenantId, options) => void seed(tenantId, options),
    nextUnhandled: async (tenantId) => {
      const t = get(tenantId);
      const open = t.emails.filter((e) => !e.archived && !kept(t, e.id));
      return open.length ? { email: { ...open[0] }, remaining: open.length } : null;
    },
    getEmail: async (tenantId, id) => {
      const t = get(tenantId);
      const e = t.emails.find((x) => x.id === id);
      return e && { ...e, kept: kept(t, e.id) };
    },
    summary: async (tenantId) => {
      const t = get(tenantId);
      return {
        archivedCount: t.emails.filter((e) => e.archived).length,
        keptCount: t.emails.filter((e) => !e.archived && kept(t, e.id)).length,
        digest: t.digest.map((d) => d.line),
      };
    },
    archive: async (tenantId, id) => {
      const e = get(tenantId).emails.find((x) => x.id === id);
      if (e) e.archived = true;
    },
    keep: async (tenantId, emailId, line, key) => {
      const t = get(tenantId);
      if (!t.digest.some((d) => d.key === key)) t.digest.push({ emailId, line, key });
    },
    hasToken: async (tenantId, c) => get(tenantId).tokens[c],
    setToken: async (tenantId, c, granted) => void (get(tenantId).tokens[c] = granted),
    latencyMs: async (tenantId) => get(tenantId).latencyMs,
    state: async (tenantId) => {
      const t = get(tenantId);
      return {
        emails: t.emails.map((e) => ({ id: e.id, archived: e.archived, kept: kept(t, e.id) })),
        digest: t.digest.map((d) => d.line),
        tokens: { ...t.tokens },
        toolLatencyMs: t.latencyMs,
      };
    },
  };
}
