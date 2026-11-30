// Infrastructure shared by every domain. Not a domain: it holds no business logic and owns no data,
// so any domain may import it (through this file, like any other folder under src/).
export { createSchemaDb, databaseUrl } from './persistence';
