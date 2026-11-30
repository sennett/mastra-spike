// Kysely access to the connectors schema (created by this domain's dbmate migrations).
import type { Generated } from 'kysely';
import { createSchemaDb } from '../../shared';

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
