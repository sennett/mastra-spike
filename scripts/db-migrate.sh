#!/usr/bin/env bash
# Runs each domain's dbmate migrations (src/<domain>/persistence/migrations) into that domain's own
# schema. Each schema keeps its own schema_migrations table. dbmate creates the schema if it's missing; the first migration also
# creates it explicitly, so the schema is owned by its migrations.
#   scripts/db-migrate.sh            # up
#   scripts/db-migrate.sh status     # any dbmate command
set -euo pipefail
cd "$(dirname "$0")/.."
DATABASE_URL="${DATABASE_URL:-$(grep -s '^DATABASE_URL=' .env | cut -d= -f2- || true)}"
DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:5432/mastra_spike}"
# Every domain with a persistence/migrations folder; its schema is the folder name with - as _.
for dir in src/*/persistence/migrations; do
  domain="${dir#src/}"; domain="${domain%%/*}"
  schema="${domain//-/_}"
  echo "== $schema ($dir)"
  npx dbmate --url "${DATABASE_URL}?sslmode=disable&search_path=${schema}" \
    --migrations-dir "$dir" --migrations-table "${schema}.schema_migrations" --no-dump-schema "${@:-up}"
done
