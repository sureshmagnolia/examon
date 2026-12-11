#!/usr/bin/env bash
# Loads a fresh local database and runs the browser E2E check.
# Needs a local Postgres you can createdb on (PGHOST/PGUSER/PGPASSWORD) plus `pg` and `playwright` on NODE_PATH.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
export PGDATABASE="${PGDATABASE:-examon_e2e}"
dropdb --if-exists "$PGDATABASE" >/dev/null 2>&1 || true
createdb "$PGDATABASE"
psql -q -d "$PGDATABASE" -f "$root/tests/sql/supabase_stubs.sql" -f "$root/supabase/schema.sql" \
  -f "$root/supabase/migrations/001_invigilation_scaling.sql" \
  -f "$root/supabase/migrations/002_restrict_faculty_direct_writes.sql" \
  $( [ "${E2E_SKIP_003:-}" = "1" ] || echo "-f $root/supabase/migrations/003_bridge_lean_reads_and_merges.sql" ) 2>&1 | grep -v -E 'NOTICE|wal_level|HINT' || true
psql -q -d "$PGDATABASE" -c 'grant select, insert, update, delete on all tables in schema public to authenticated'
node "$root/tests/e2e/invigilation_concurrency.e2e.mjs"
node "$root/tests/e2e/examflow_lean.e2e.mjs"
