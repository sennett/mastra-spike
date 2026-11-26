// Kysely access to the job_executor schema (created by this domain's dbmate migrations).
import { Kysely, PostgresDialect, type ColumnType, type Generated } from 'kysely';
import pg from 'pg';

export const JOB_EXECUTOR_SCHEMA = 'job_executor';

type Json = ColumnType<unknown, string | null, string | null>;
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface JobExecutorDatabase {
  jobs: {
    id: string;
    tenant_id: string;
    prompt: string;
    instructions: string | null;
    state: string;
    interrupt: Json;
    pause_requested: Generated<boolean>;
    access: ColumnType<unknown, string, string>;
    current_run_id: string | null;
    restarts_without_tool_calls: Generated<number>;
    completion_summary: string | null;
    result: string | null;
    error: string | null;
    created_at: Timestamp;
    updated_at: Timestamp;
    completed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  };
  job_runs: {
    run_id: string;
    job_id: string;
    reason: string;
    status: string;
    recoveries: Generated<number>;
    tool_calls: Generated<number>;
    started_at: Timestamp;
    ended_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  };
  job_events: {
    id: Generated<string>;
    job_id: string;
    at: Timestamp;
    type: string;
    message: string;
  };
}

export function databaseUrl() {
  return process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/mastra_spike';
}

export function createJobExecutorDb(url = databaseUrl()) {
  return new Kysely<JobExecutorDatabase>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 5 }) }),
  }).withSchema(JOB_EXECUTOR_SCHEMA);
}
export type JobExecutorDb = ReturnType<typeof createJobExecutorDb>;
