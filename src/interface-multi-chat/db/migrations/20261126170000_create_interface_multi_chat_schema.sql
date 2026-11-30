-- migrate:up
-- The chat domain's own tables. What each column means is documented in
-- src/interface-multi-chat/ledger.ts; the schema layout is in AGENTS.md.
create schema if not exists interface_multi_chat;

create table interface_multi_chat.tool_calls (
  tenant_id text not null,
  idempotency_key text not null,
  tool text not null,
  status text not null check (status in ('started', 'succeeded', 'failed')),
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, idempotency_key)
);

-- migrate:down
drop table interface_multi_chat.tool_calls;
