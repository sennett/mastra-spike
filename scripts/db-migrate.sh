#!/usr/bin/env bash
# Runs each domain's dbmate migrations into that domain's own schema. Each schema keeps its own
# schema_migrations table. dbmate creates the schema if it's missing; the first migration also
# creates it explicitly, so the schema is owned by its migrations.
#   scripts/db-migrate.sh            # up
#   scripts/db-migrate.sh status     # any dbmate command
set -euo pipefail
cd "$(dirname "$0")/.."
DATABASE_URL="${DATABASE_URL:-$(grep -s '^DATABASE_URL=' .env | cut -d= -f2- || true)}"
DATABASE_URL="${DATABASE_URL:-postgres://postgres:postgres@localhost:5432/mastra_spike}"
for entry in connectors:src/connectors job_executor:src/job-executor interface_multi_chat:src/interface-multi-chat; do
  schema="${entry%%:*}"
  dir="${entry#*:}/persistence/migrations"
  echo "== $schema ($dir)"
  npx dbmate --url "${DATABASE_URL}?sslmode=disable&search_path=${schema}" \
    --migrations-dir "$dir" --migrations-table "${schema}.schema_migrations" --no-dump-schema "${@:-up}"
done
