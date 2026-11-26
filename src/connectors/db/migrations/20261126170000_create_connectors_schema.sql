-- migrate:up
-- The fake external services (Gmail, Google Drive) and their per-tenant OAuth tokens.
create schema if not exists connectors;

create table connectors.emails (
  tenant_id text not null,
  id text not null,
  from_address text not null,
  subject text not null,
  body text not null,
  date text not null,
  archived boolean not null default false,
  primary key (tenant_id, id)
);

-- The "Inbox digest" Drive document: one row per line. A kept email is one with a line here.
-- idempotency_key makes a repeated tool call (e.g. after crash recovery) add the line only once.
create table connectors.digest_lines (
  id bigserial primary key,
  tenant_id text not null,
  email_id text not null,
  line text not null,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, idempotency_key)
);
create index digest_lines_tenant_email_idx on connectors.digest_lines (tenant_id, email_id);

create table connectors.tokens (
  tenant_id text not null,
  connector text not null check (connector in ('gmail', 'drive')),
  granted boolean not null,
  primary key (tenant_id, connector)
);

-- Simulation settings: how long each connector call sleeps.
create table connectors.settings (
  tenant_id text primary key,
  tool_latency_ms integer not null check (tool_latency_ms >= 0)
);

-- migrate:down
drop table connectors.settings;
drop table connectors.tokens;
drop table connectors.digest_lines;
drop table connectors.emails;
