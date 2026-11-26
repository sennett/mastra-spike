// Kysely access to the interface_multi_chat schema (created by this domain's dbmate migrations).
import { Kysely, PostgresDialect, type ColumnType } from 'kysely';
import pg from 'pg';

export const INTERFACE_MULTI_CHAT_SCHEMA = 'interface_multi_chat';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface ChatDatabase {
  tool_calls: {
    idempotency_key: string;
    tool: string;
    status: string;
    result: ColumnType<unknown, string | null | undefined, string | null>;
    created_at: Timestamp;
    updated_at: Timestamp;
  };
}

export function databaseUrl() {
  return process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/mastra_spike';
}

export function createChatDb(url = databaseUrl()) {
  return new Kysely<ChatDatabase>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 5 }) }),
  }).withSchema(INTERFACE_MULTI_CHAT_SCHEMA);
}
export type ChatDb = ReturnType<typeof createChatDb>;
