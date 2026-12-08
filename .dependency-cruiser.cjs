// Dependency rules, checked statically by `npm run lint:deps` (dependency-cruiser).
//
// Every top-level folder under src/ is a domain (today: interface-multi-chat, job-executor,
// connectors; shared holds infrastructure). The rules are generic, so a new domain gets them
// automatically:
//   1. A domain may use another domain only through its public interface, src/<domain>/index.ts.
//   2. Domains may not depend on each other in both directions (no cycle between domains).
//   3. No import cycle between files, including files inside the same domain.
//   1a. A domain's test interface, src/<domain>/testing.ts, may be imported only by test files.
//   4. App-level persistence stays in src/<domain>/persistence/: only files there may use Kysely or pg,
//      and the rest of the domain uses it only through src/<domain>/persistence/index.ts.
// Type-only imports count (tsPreCompilationDeps), and test files are checked like any other file.

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'only-public-interface',
      severity: 'error',
      comment: "Import another domain only through its public interface (src/<domain>/index.ts), never its internals.",
      from: { path: '^src/([^/]+)/', pathNot: '^src/[^/]+/persistence/' },
      to: { path: '^src/[^/]+/', pathNot: ['^src/$1/', '^src/[^/]+/index\\.ts$', '^src/[^/]+/testing\\.ts$'] },
    },
    {
      name: 'testing-interface-only-from-tests',
      severity: 'error',
      comment: "A domain's test interface (src/<domain>/testing.ts) is for test files only, so the server never bundles it.",
      from: { path: '^src/', pathNot: ['\\.test\\.ts$', '^src/[^/]+/testing\\.ts$'] },
      to: { path: '^src/[^/]+/testing\\.ts$' },
    },
    {
      name: 'only-public-interface-from-persistence',
      severity: 'error',
      comment: 'Persistence folders may also use the shared Postgres helper, src/shared/persistence/index.ts, but no other internals.',
      from: { path: '^src/([^/]+)/persistence/' },
      to: { path: '^src/[^/]+/', pathNot: ['^src/$1/', '^src/[^/]+/index\\.ts$', '^src/shared/persistence/index\\.ts$'] },
    },
    {
      name: 'no-bidirectional-domains',
      severity: 'error',
      comment: 'Domains may not depend on each other in both directions, directly or through other domains.',
      scope: 'folder',
      from: { path: '^src/[^/]+$' },
      to: { path: '^src/[^/]+$', circular: true },
    },
    {
      name: 'database-access-only-in-persistence',
      severity: 'error',
      comment:
        "App-level persistence lives in src/<domain>/persistence/: only files there may use Kysely or pg. " +
        "That includes the shared Kysely helper (src/shared/persistence). " +
        "Mastra's own storage (@mastra/pg, which creates and owns the *_mastra schemas) is exempt.",
      from: { path: '^src/', pathNot: '^src/[^/]+/persistence/' },
      to: { path: '^node_modules/(@types/)?(kysely|pg|pg-[^/]+)/' },
    },
    {
      name: 'persistence-through-its-index',
      severity: 'error',
      comment:
        "Outside src/<domain>/persistence/, use a domain's persistence only through src/<domain>/persistence/index.ts.",
      from: { path: '^src/([^/]+)/', pathNot: '^src/[^/]+/persistence/' },
      to: { path: '^src/$1/persistence/', pathNot: '^src/$1/persistence/index\\.ts$' },
    },
    {
      name: 'no-circular-files',
      severity: 'error',
      comment: 'No import cycle between files, including files inside the same domain.',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '/public/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'require', 'node', 'default'] },
  },
};
