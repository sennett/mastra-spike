// State of the simulated connectors, per tenant: the Gmail inbox, the Drive "Inbox digest" document,
// OAuth tokens, and the simulated latency. Two implementations of one interface: Postgres for the
// app (state survives restarts), in memory for unit tests.
//
// A tenant is seeded with the defaults (10 emails, 20s latency, Gmail connected, Drive not) the
// first time it is used, and re-seeded by reset().
import { sql } from 'kysely';
import type { ConnectorsDb } from './db';
import {
  CONNECTORS,
  DEFAULT_GRANTS,
  DEFAULT_LATENCY_MS,
  seedEmails,
  type ConnectorName,
  type Email,
  type InboxSpec,
} from './fixtures';

export interface ConnectorsState {
  emails: Array<{ id: string; archived: boolean; kept: boolean }>;
  digest: string[];
  tokens: Record<ConnectorName, boolean>;
  toolLatencyMs: number;
}

export interface ConnectorsStore {
  reset(tenantId: string, options?: { emails?: InboxSpec; latencyMs?: number }): Promise<void>;
  // The first email still in the inbox that hasn't been handled (archived, or kept in the digest).
  nextUnhandled(tenantId: string): Promise<{ email: Email; remaining: number } | null>;
  getEmail(tenantId: string, id: string): Promise<Email | undefined>;
  archive(tenantId: string, id: string): Promise<void>;
  // Adds a digest line for the email. A repeat with the same idempotency key adds nothing.
  keep(tenantId: string, emailId: string, line: string, idempotencyKey: string): Promise<void>;
  hasToken(tenantId: string, connector: ConnectorName): Promise<boolean>;
  setToken(tenantId: string, connector: ConnectorName, granted: boolean): Promise<void>;
  latencyMs(tenantId: string): Promise<number>;
  state(tenantId: string): Promise<ConnectorsState>;
}

// ---------- In memory (unit tests) ----------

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
      const e = get(tenantId).emails.find((x) => x.id === id);
      return e && { ...e };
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

// ---------- Postgres (the app) ----------

export function pgConnectorsStore(db: ConnectorsDb): ConnectorsStore {
  const seed = async (tenantId: string, options: { emails?: InboxSpec; latencyMs?: number } = {}) => {
    const emails = seedEmails(options.emails); // validates before touching the database
    await db.transaction().execute(async (tx) => {
      await tx.deleteFrom('digest_lines').where('tenant_id', '=', tenantId).execute();
      await tx.deleteFrom('emails').where('tenant_id', '=', tenantId).execute();
      await tx.deleteFrom('tokens').where('tenant_id', '=', tenantId).execute();
      await tx.deleteFrom('settings').where('tenant_id', '=', tenantId).execute();
      await tx
        .insertInto('emails')
        .values(emails.map((e) => ({ tenant_id: tenantId, id: e.id, from_address: e.from, subject: e.subject, body: e.body, date: e.date, archived: false })))
        .execute();
      await tx
        .insertInto('tokens')
        .values(CONNECTORS.map((c) => ({ tenant_id: tenantId, connector: c, granted: DEFAULT_GRANTS[c] })))
        .execute();
      // The settings row doubles as "this tenant has been seeded".
      await tx.insertInto('settings').values({ tenant_id: tenantId, tool_latency_ms: Math.max(0, options.latencyMs ?? DEFAULT_LATENCY_MS) }).execute();
    });
  };
  const ensureSeeded = async (tenantId: string) => {
    const row = await db.selectFrom('settings').select('tenant_id').where('tenant_id', '=', tenantId).executeTakeFirst();
    if (!row) await seed(tenantId);
  };
  const toEmail = (r: { id: string; from_address: string; subject: string; body: string; date: string; archived: boolean }): Email => ({
    id: r.id,
    from: r.from_address,
    subject: r.subject,
    body: r.body,
    date: r.date,
    archived: r.archived,
  });
  const unhandled = (tenantId: string) =>
    db
      .selectFrom('emails as e')
      .where('e.tenant_id', '=', tenantId)
      .where('e.archived', '=', false)
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('digest_lines as d').select(sql`1`.as('one')).whereRef('d.tenant_id', '=', 'e.tenant_id').whereRef('d.email_id', '=', 'e.id'))),
      );

  return {
    reset: seed,
    nextUnhandled: async (tenantId) => {
      await ensureSeeded(tenantId);
      const first = await unhandled(tenantId).selectAll('e').orderBy('e.id').limit(1).executeTakeFirst();
      if (!first) return null;
      const { count } = await unhandled(tenantId).select((eb) => eb.fn.countAll<string>().as('count')).executeTakeFirstOrThrow();
      return { email: toEmail(first), remaining: Number(count) };
    },
    getEmail: async (tenantId, id) => {
      await ensureSeeded(tenantId);
      const r = await db.selectFrom('emails').selectAll().where('tenant_id', '=', tenantId).where('id', '=', id).executeTakeFirst();
      return r && toEmail(r);
    },
    archive: async (tenantId, id) => {
      await db.updateTable('emails').set({ archived: true }).where('tenant_id', '=', tenantId).where('id', '=', id).execute();
    },
    keep: async (tenantId, emailId, line, key) => {
      await db
        .insertInto('digest_lines')
        .values({ tenant_id: tenantId, email_id: emailId, line, idempotency_key: key })
        .onConflict((oc) => oc.columns(['tenant_id', 'idempotency_key']).doNothing())
        .execute();
    },
    hasToken: async (tenantId, c) => {
      await ensureSeeded(tenantId);
      const r = await db.selectFrom('tokens').select('granted').where('tenant_id', '=', tenantId).where('connector', '=', c).executeTakeFirst();
      return Boolean(r?.granted);
    },
    setToken: async (tenantId, c, granted) => {
      await ensureSeeded(tenantId);
      await db
        .insertInto('tokens')
        .values({ tenant_id: tenantId, connector: c, granted })
        .onConflict((oc) => oc.columns(['tenant_id', 'connector']).doUpdateSet({ granted }))
        .execute();
    },
    latencyMs: async (tenantId) => {
      await ensureSeeded(tenantId);
      const r = await db.selectFrom('settings').select('tool_latency_ms').where('tenant_id', '=', tenantId).executeTakeFirst();
      return r?.tool_latency_ms ?? DEFAULT_LATENCY_MS;
    },
    state: async (tenantId) => {
      await ensureSeeded(tenantId);
      const [emails, digest, tokens, settings] = await Promise.all([
        db.selectFrom('emails').select(['id', 'archived']).where('tenant_id', '=', tenantId).orderBy('id').execute(),
        db.selectFrom('digest_lines').select(['email_id', 'line']).where('tenant_id', '=', tenantId).orderBy('id').execute(),
        db.selectFrom('tokens').select(['connector', 'granted']).where('tenant_id', '=', tenantId).execute(),
        db.selectFrom('settings').select('tool_latency_ms').where('tenant_id', '=', tenantId).executeTakeFirst(),
      ]);
      const keptIds = new Set(digest.map((d) => d.email_id));
      return {
        emails: emails.map((e) => ({ id: e.id, archived: e.archived, kept: keptIds.has(e.id) })),
        digest: digest.map((d) => d.line),
        tokens: Object.fromEntries(CONNECTORS.map((c) => [c, Boolean(tokens.find((t) => t.connector === c)?.granted)])) as Record<ConnectorName, boolean>,
        toolLatencyMs: settings?.tool_latency_ms ?? DEFAULT_LATENCY_MS,
      };
    },
  };
}
