-- migrate:up
-- Jobs and their link to the Mastra runs that execute them. Mastra's own tables live in
-- job_executor_mastra (created by @mastra/pg), traces in job_executor_mastra_trace.
create schema if not exists job_executor;

create table job_executor.jobs (
  id text primary key,
  tenant_id text not null,
  -- What the job is for. Compared with other jobs' prompts to find overlapping jobs.
  prompt text not null,
  -- How to do it (optional): passed to the agent with the prompt, but not compared.
  instructions text,
  state text not null check (state in ('Starting', 'Running', 'Paused', 'Completed', 'Failed', 'Cancelled')),
  interrupt jsonb,
  pause_requested boolean not null default false,
  -- What the job's tools read and write, for overlap detection: { reads: [...], writes: [...] }.
  access jsonb not null,
  -- The Mastra run currently executing this job (see job_runs).
  current_run_id text,
  restarts_without_tool_calls integer not null default 0,
  -- Set by the complete_job tool; the job completes when the run that set it ends.
  completion_summary text,
  result text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index jobs_tenant_state_idx on job_executor.jobs (tenant_id, state);

-- Every Mastra run a job has had. A job has one run at a time; a new run starts when the previous
-- one ended without completing the job. Resuming or recovering a run keeps its run_id.
create table job_executor.job_runs (
  run_id text primary key,
  job_id text not null references job_executor.jobs (id),
  reason text not null check (reason in ('start', 'continue')),
  status text not null check (status in ('running', 'suspended', 'finished', 'failed', 'cancelled')),
  recoveries integer not null default 0,
  tool_calls integer not null default 0,
  started_at timestamptz not null default now(),
  ended_at timestamptz
);
create index job_runs_job_idx on job_executor.job_runs (job_id);

alter table job_executor.jobs
  add constraint jobs_current_run_fk foreign key (current_run_id) references job_executor.job_runs (run_id) deferrable initially deferred;

create table job_executor.job_events (
  id bigserial primary key,
  job_id text not null references job_executor.jobs (id),
  at timestamptz not null default now(),
  type text not null,
  message text not null
);
create index job_events_job_idx on job_executor.job_events (job_id, id);

-- migrate:down
drop table job_executor.job_events;
alter table job_executor.jobs drop constraint jobs_current_run_fk;
drop table job_executor.job_runs;
drop table job_executor.jobs;
