#!/usr/bin/env bash
# Fires N simultaneous volunteer calls at a slot needing 5 people; exactly 5 must win.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; root="$here/../.."
db="${TEST_DB:-examon_rpc_conc}"; n="${N:-30}"
dropdb --if-exists "$db" >/dev/null 2>&1 || true; createdb "$db"
psql -q -d "$db" -f "$here/supabase_stubs.sql" >/dev/null 2>&1
psql -q -d "$db" -f "$root/supabase/schema.sql" -f "$root/supabase/migrations/001_invigilation_scaling.sql" -f "$root/supabase/migrations/002_restrict_faculty_direct_writes.sql" >/dev/null 2>&1
staff=$(for i in $(seq 1 "$n"); do printf '{"email":"f%s@x.com"},' "$i"; done)
psql -q -d "$db" <<SQL
insert into colleges (id, data) values ('c1', '{"allowedUsers":["admin@x.com"]}');
insert into college_system_data (college_id, doc_id, data) values ('c1','staff', jsonb_build_object('examStaffData', '[${staff%,}]'));
insert into slots_daily (college_id, shard_id, data) values ('c1','2026-12-15', jsonb_build_object('data','{"15.12.2026 | 09:30 AM":{"required":5,"assigned":[],"isLocked":false},"15.12.2026 | 02:00 PM":{"required":40,"assigned":[],"isLocked":false}}'));
SQL
for i in $(seq 1 "$n"); do
  for k in "15.12.2026 | 09:30 AM" "15.12.2026 | 02:00 PM"; do
  (psql -qAt -d "$db" -c "set role authenticated; select set_config('request.jwt.claims', '{\"email\":\"f$i@x.com\",\"role\":\"authenticated\"}', false);
     select public.invig_apply_slot_ops('c1','2026-12-15','$k', '[{\"op\":\"arr_add\",\"field\":\"assigned\",\"id\":\"f$i@x.com\",\"value\":\"f$i@x.com\"}]')->>'code';" | tail -1) &
  done
done | sort | uniq -c
wait
psql -qAt -d "$db" -c "select key, jsonb_array_length(value->'assigned') from slots_daily, jsonb_each(public.invig_shard_map(data))"
dropdb "$db"
