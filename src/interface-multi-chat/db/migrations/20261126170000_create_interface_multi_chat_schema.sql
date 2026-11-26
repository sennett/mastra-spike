-- migrate:up
-- Application data for the chat domain. Mastra's own tables (threads, messages, run snapshots)
-- live in interface_multi_chat_mastra (created by @mastra/pg), traces in interface_multi_chat_mastra_trace.
create schema if not exists interface_multi_chat;

-- Idempotency ledger for the chat agent's tools. A durable run that is recovered after a crash can
-- run the same tool call again; the ledger makes it return the first call's result instead of
-- repeating the side effect (e.g. creating a second job).
create table interface_multi_chat.tool_calls (
  idempotency_key text primary key,
  tool text not null,
  status text not null check (status in ('started', 'succeeded', 'failed')),
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- migrate:down
drop table interface_multi_chat.tool_calls;
