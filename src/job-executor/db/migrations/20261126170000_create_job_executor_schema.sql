-- migrate:up
-- The Job Executor's own tables. What each column means is documented on the TypeScript types in
-- src/job-executor/store.ts; the schema layout is in AGENTS.md.
create schema if not exists job_executor;

create table job_executor.jobs (
  id text primary key,
  tenant_id text not null,
  idempotency_key text,
  prompt text not null,
  instructions text,
  -- A copy of JOB_STATES in store.ts, kept as a second guard.
  state text not null check (state in ('Starting', 'Running', 'Paused', 'Completed', 'Failed', 'Cancelled')),
  interrupt jsonb,
  hold_until timestamptz,
  pause_requested boolean not null default false,
  access jsonb not null,
  current_run_id text,
  restarts_without_tool_calls integer not null default 0,
  completion_summary text,
  result text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (tenant_id, idempotency_key)
);
-- listJobs: a tenant's jobs, newest first.
create index jobs_tenant_created_idx on job_executor.jobs (tenant_id, created_at desc, id desc);
-- Startup recovery: every active job, across tenants.
create index jobs_active_idx on job_executor.jobs (state) where state in ('Starting', 'Running', 'Paused');

create table job_executor.job_runs (
  run_id text primary key,
  tenant_id text not null,
  job_id text not null references job_executor.jobs (id),
  -- A copy of RUN_REASONS / RUN_STATUSES in store.ts, kept as a second guard.
  reason text not null check (reason in ('start', 'continue')),
  status text not null check (status in ('running', 'suspended', 'finished', 'failed', 'cancelled')),
  recoveries integer not null default 0,
  tool_calls integer not null default 0,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create index job_runs_tenant_job_idx on job_executor.job_runs (tenant_id, job_id, started_at);

alter table job_executor.jobs
  add constraint jobs_current_run_fk foreign key (current_run_id) references job_executor.job_runs (run_id) deferrable initially deferred;

create table job_executor.job_events (
  id bigserial primary key,
  tenant_id text not null,
  job_id text not null references job_executor.jobs (id),
  at timestamptz not null default now(),
  type text not null,
  message text not null,
  payload jsonb
);
create index job_events_tenant_job_idx on job_executor.job_events (tenant_id, job_id, id);
-- The interrupt feed: a tenant's latest interrupts.
create index job_events_tenant_type_idx on job_executor.job_events (tenant_id, type, id desc);

-- migrate:down
drop table job_executor.job_events;
alter table job_executor.jobs drop constraint jobs_current_run_fk;
drop table job_executor.job_runs;
drop table job_executor.jobs;
