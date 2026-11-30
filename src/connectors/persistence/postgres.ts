// The Postgres ConnectorsStore, for the app: Kysely access to the `connectors` schema (created by this
// domain's dbmate migrations, in ./migrations) and the adapter on top of it.
import { sql, type Generated } from 'kysely';
import { createSchemaDb } from '../../shared/persistence';
import { CONNECTORS, DEFAULT_GRANTS, DEFAULT_LATENCY_MS, seedEmails, type ConnectorName, type Email, type InboxSpec } from '../fixtures';
import type { ConnectorsStore } from './istore';

export const CONNECTORS_SCHEMA = 'connectors';

export interface ConnectorsDatabase {
  emails: {
    tenant_id: string;
    id: string;
    from_address: string;
    subject: string;
    body: string;
    date: string;
    archived: boolean;
  };
  digest_lines: {
    id: Generated<string>;
    tenant_id: string;
    email_id: string;
    line: string;
    idempotency_key: string;
    created_at: Generated<Date>;
  };
  tokens: { tenant_id: string; connector: string; granted: boolean };
  settings: { tenant_id: string; tool_latency_ms: number };
}

export function createConnectorsDb(url?: string) {
  return createSchemaDb<ConnectorsDatabase>(CONNECTORS_SCHEMA, url);
}
export type ConnectorsDb = ReturnType<typeof createConnectorsDb>;


export function pgConnectorsStore(db: ConnectorsDb): ConnectorsStore {
  type Tx = Parameters<Parameters<ReturnType<ConnectorsDb['transaction']>['execute']>[0]>[0];
  // The settings row doubles as "this tenant has been seeded"; the caller inserts it first.
  const insertSeedRows = async (tx: Tx, tenantId: string, emails: Email[]) => {
    await tx
      .insertInto('emails')
      .values(emails.map((e) => ({ tenant_id: tenantId, id: e.id, from_address: e.from, subject: e.subject, body: e.body, date: e.date, archived: false })))
      .execute();
    await tx
      .insertInto('tokens')
      .values(CONNECTORS.map((c) => ({ tenant_id: tenantId, connector: c, granted: DEFAULT_GRANTS[c] })))
      .execute();
  };
  const seed = async (tenantId: string, options: { emails?: InboxSpec; latencyMs?: number } = {}) => {
    const emails = seedEmails(options.emails); // validates before touching the database
    await db.transaction().execute(async (tx) => {
      await tx.deleteFrom('digest_lines').where('tenant_id', '=', tenantId).execute();
      await tx.deleteFrom('emails').where('tenant_id', '=', tenantId).execute();
      await tx.deleteFrom('tokens').where('tenant_id', '=', tenantId).execute();
      await tx.deleteFrom('settings').where('tenant_id', '=', tenantId).execute();
      await tx.insertInto('settings').values({ tenant_id: tenantId, tool_latency_ms: Math.max(0, options.latencyMs ?? DEFAULT_LATENCY_MS) }).execute();
      await insertSeedRows(tx, tenantId, emails);
    });
  };
  // Seeds a tenant on first use. Race-safe: only the transaction whose settings insert wins seeds;
  // a concurrent one waits on that row, then finds it there and does nothing.
  const ensureSeeded = async (tenantId: string) => {
    await db.transaction().execute(async (tx) => {
      const won = await tx
        .insertInto('settings')
        .values({ tenant_id: tenantId, tool_latency_ms: DEFAULT_LATENCY_MS })
        .onConflict((oc) => oc.column('tenant_id').doNothing())
        .returning('tenant_id')
        .executeTakeFirst();
      if (won) await insertSeedRows(tx, tenantId, seedEmails());
    });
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
      // The first unhandled email and how many there are, in one query.
      const first = await unhandled(tenantId)
        .selectAll('e')
        .select(sql<string>`count(*) over ()`.as('remaining'))
        .orderBy('e.id')
        .limit(1)
        .executeTakeFirst();
      return first ? { email: toEmail(first), remaining: Number(first.remaining) } : null;
    },
    getEmail: async (tenantId, id) => {
      await ensureSeeded(tenantId);
      const r = await db
        .selectFrom('emails as e')
        .selectAll('e')
        .select(({ exists, selectFrom }) =>
          exists(selectFrom('digest_lines as d').select(sql`1`.as('one')).whereRef('d.tenant_id', '=', 'e.tenant_id').whereRef('d.email_id', '=', 'e.id')).as('kept'),
        )
        .where('e.tenant_id', '=', tenantId)
        .where('e.id', '=', id)
        .executeTakeFirst();
      return r && { ...toEmail(r), kept: Boolean(r.kept) };
    },
    summary: async (tenantId) => {
      await ensureSeeded(tenantId);
      // Counted in one aggregate query; the digest is a separate, bounded read.
      const [counts, digest] = await Promise.all([
        db
          .selectFrom('emails as e')
          .select([
            sql<string>`count(*) filter (where e.archived)`.as('archived'),
            sql<string>`count(*) filter (where not e.archived and exists (select 1 from connectors.digest_lines d where d.tenant_id = e.tenant_id and d.email_id = e.id))`.as(
              'kept',
            ),
          ])
          .where('e.tenant_id', '=', tenantId)
          .executeTakeFirstOrThrow(),
        db.selectFrom('digest_lines').select('line').where('tenant_id', '=', tenantId).orderBy('id').execute(),
      ]);
      return { archivedCount: Number(counts.archived), keptCount: Number(counts.kept), digest: digest.map((d) => d.line) };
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
