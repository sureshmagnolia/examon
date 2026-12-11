#!/usr/bin/env bash
# Runs the SQL tests against a throwaway local Postgres database.
# Usage: tests/sql/run.sh   (as a user that can createdb; honours PGHOST/PGUSER/PGPASSWORD)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$here/../.."
db="${TEST_DB:-examon_rpc_test}"
dropdb --if-exists "$db" >/dev/null 2>&1 || true
createdb "$db"
psql -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/supabase_stubs.sql" >/dev/null 2>&1
psql -q -v ON_ERROR_STOP=1 -d "$db" \
  -f "$root/supabase/schema.sql" \
  -f "$root/supabase/migrations/001_invigilation_scaling.sql" \
  -f "$root/supabase/migrations/001_invigilation_scaling.sql" \
  -f "$root/supabase/migrations/002_restrict_faculty_direct_writes.sql" \
  -f "$root/supabase/migrations/003_bridge_lean_reads_and_merges.sql" \
  -f "$root/supabase/migrations/003_bridge_lean_reads_and_merges.sql" 2>&1 | grep -v -E 'NOTICE|wal_level|HINT' || true
psql -q -d "$db" -c 'grant select, insert, update, delete on all tables in schema public to authenticated' >/dev/null
psql -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/invigilation_rpc_test.sql" 2>&1 | grep -E 'ok -|FAILED|ERROR'
psql -q -v ON_ERROR_STOP=1 -d "$db" -f "$here/bridge_rpc_test.sql" 2>&1 | grep -E 'ok -|FAILED|ERROR' 
node "$here/merge_parity.mjs" "$db"
dropdb "$db"
