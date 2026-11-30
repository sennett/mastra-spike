// Kysely access to the job_executor schema (created by this domain's dbmate migrations).
import type { ColumnType, Generated } from 'kysely';
import { createSchemaDb } from '../../shared';

export const JOB_EXECUTOR_SCHEMA = 'job_executor';

type Json = ColumnType<unknown, string | null, string | null>;
type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export interface JobExecutorDatabase {
  jobs: {
    id: string;
    tenant_id: string;
    idempotency_key: string | null;
    prompt: string;
    instructions: string | null;
    state: string;
    interrupt: Json;
    hold_until: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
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
    tenant_id: string;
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
    tenant_id: string;
    job_id: string;
    at: Timestamp;
    type: string;
    message: string;
    payload: Json;
  };
}

export function createJobExecutorDb(url?: string) {
  return createSchemaDb<JobExecutorDatabase>(JOB_EXECUTOR_SCHEMA, url);
}
export type JobExecutorDb = ReturnType<typeof createJobExecutorDb>;
