// Postgres access shared by every domain's persistence folder: the database URL and a Kysely instance
// scoped to one schema. Only persistence folders may use Kysely or pg (enforced by `npm run lint:deps`).
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

// The one Postgres database every domain uses, each in its own schemas (see AGENTS.md).
export function databaseUrl() {
  return process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/mastra_spike';
}

// A Kysely instance on its own small pool, scoped to one schema.
export function createSchemaDb<DB>(schema: string, url = databaseUrl()) {
  return new Kysely<DB>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 5 }) }),
  }).withSchema(schema);
}
