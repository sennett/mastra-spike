// Infrastructure shared by every domain. Not a domain: it holds no business logic and owns no data,
// so any domain may import it (through this file, like any other folder under src/).
// The database URL, for Mastra's own storage (PostgresStore). App-level Kysely access (createSchemaDb)
// is only for persistence folders, which import it from ./persistence (enforced by `npm run lint:deps`).
export { databaseUrl } from './persistence';
