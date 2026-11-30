// Database tests: run against the docker-compose Postgres, in the separate mastra_spike_test
// database (never the app's), which `npm run test:db` migrates first.
import { defineConfig } from 'vitest/config';

export const TEST_DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/mastra_spike_test';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.db.test.ts'],
    setupFiles: ['vitest.setup.ts'],
    restoreMocks: true,
    fileParallelism: false,
    env: { DATABASE_URL: TEST_DATABASE_URL },
  },
});
