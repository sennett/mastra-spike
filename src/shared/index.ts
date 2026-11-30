// Infrastructure shared by every domain. Not a domain: it holds no business logic and owns no data,
// so any domain may import it (through this file, like any other folder under src/).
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
