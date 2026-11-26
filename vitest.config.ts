import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Database tests need Postgres: run them with `npm run test:db`.
    exclude: ['src/**/*.db.test.ts', 'node_modules/**'],
    setupFiles: ['vitest.setup.ts'],
    restoreMocks: true,
  },
});
