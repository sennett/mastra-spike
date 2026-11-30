#!/usr/bin/env bash
# Every SQL migration lives in src/<domain>/persistence/migrations/, the only place
# scripts/db-migrate.sh looks. Run by `npm run lint:deps`, next to the import rules in
# .dependency-cruiser.cjs, which dependency-cruiser can't apply to .sql files.
set -euo pipefail
cd "$(dirname "$0")/.."
stray=$(find src -name '*.sql' -not -path 'src/*/persistence/migrations/*' -not -path '*/public/*')
if [ -n "$stray" ]; then
  echo "SQL files outside src/<domain>/persistence/migrations/ (db:migrate would never run them):" >&2
  echo "$stray" >&2
  exit 1
fi
