// Dependency rules, checked statically by `npm run lint:deps` (dependency-cruiser).
//
// Every top-level folder under src/ is a domain (today: interface-multi-chat, job-executor). The
// rules are generic, so a new domain gets them automatically:
//   1. A domain may use another domain only through its public interface, src/<domain>/index.ts.
//   2. Domains may not depend on each other in both directions (no cycle between domains).
//   3. No import cycle between files, including files inside the same domain.
// Type-only imports count (tsPreCompilationDeps), and test files are checked like any other file.

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'only-public-interface',
      severity: 'error',
      comment: "Import another domain only through its public interface (src/<domain>/index.ts), never its internals.",
      from: { path: '^src/([^/]+)/' },
      to: { path: '^src/[^/]+/', pathNot: ['^src/$1/', '^src/[^/]+/index\\.ts$'] },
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
