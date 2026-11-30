// Kysely access to the interface_multi_chat schema (created by this domain's dbmate migrations, in
// ./migrations): the connection and table types every use case in this folder (ledger.ts) builds on.
import type { ColumnType } from 'kysely';
import { createSchemaDb } from '../../shared/persistence';

export const INTERFACE_MULTI_CHAT_SCHEMA = 'interface_multi_chat';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface ChatDatabase {
  tool_calls: {
    tenant_id: string;
    idempotency_key: string;
    tool: string;
    status: string;
    result: ColumnType<unknown, string | null | undefined, string | null>;
    created_at: Timestamp;
    updated_at: Timestamp;
  };
}

export function createChatDb(url?: string) {
  return createSchemaDb<ChatDatabase>(INTERFACE_MULTI_CHAT_SCHEMA, url);
}
export type ChatDb = ReturnType<typeof createChatDb>;
