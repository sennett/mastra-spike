// Kysely access to the connectors schema (created by this domain's dbmate migrations).
import { Kysely, PostgresDialect, type Generated } from 'kysely';
import pg from 'pg';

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

export function databaseUrl() {
  return process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/mastra_spike';
}

export function createConnectorsDb(url = databaseUrl()) {
  return new Kysely<ConnectorsDatabase>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 5 }) }),
  }).withSchema(CONNECTORS_SCHEMA);
}
export type ConnectorsDb = ReturnType<typeof createConnectorsDb>;
