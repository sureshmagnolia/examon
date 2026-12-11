-- Tests for migration 003 (bridge_get_doc / bridge_merge_doc). Loaded after schema + 001..003.
\set ON_ERROR_STOP 1
set client_min_messages = notice;

create or replace function pg_temp.as_user(em text) returns void language plpgsql as $$
begin
    perform set_config('request.jwt.claims', json_build_object('email', em, 'role', 'authenticated')::text, false);
end $$;

create or replace function pg_temp.check(cond boolean, label text) returns void language plpgsql as $$
begin
    if cond is not true then raise exception 'TEST FAILED: %', label; end if;
    raise notice 'ok - %', label;
end $$;

insert into public.colleges (id, data) values
  ('b1', '{"admins":["boss@x.com"],"allowedUsers":["boss@x.com","Team@x.com"],"examCollegeName":"Bridge College"}'),
  ('b2', '{"admins":["other@x.com"],"allowedUsers":["other@x.com"]}');
insert into public.college_system_data (college_id, doc_id, data) values
  ('b1', 'settings', '{"examCollegeName":"Bridge College","examCollegeLogo":"data:image/png;base64,AAAA","nested":{"a":1,"b":2}}'),
  ('b2', 'staff', '{"secret":"b2 only"}'),
  ('b1', 'staff', jsonb_build_object('examStaffData', '[{"email":"fac@x.com"}]'));
insert into public.exam_sessions (college_id, session_id, exam_timestamp, data) values
  ('b1', 's1', 1, '{"date":"15.12.2026","meta":{"examTimestamp":1}}');

-- Pure merge engine
select pg_temp.check(public.bridge_apply_merge_ops('{"a":{"x":1},"keep":true}',
  '[{"o":"set","p":["a","y"],"v":2},{"o":"unset","p":["keep"]}]') = '{"a":{"x":1,"y":2}}', 'nested set + unset');
select pg_temp.check(public.bridge_apply_merge_ops('{"a":5}', '[{"o":"set","p":["a","b"],"v":1}]') = '{"a":{"b":1}}',
  'non-object parent becomes object');
select pg_temp.check(public.bridge_apply_merge_ops('{"a":5}', '[{"o":"obj","p":["a"]}]') = '{"a":{}}', 'obj replaces scalar');
select pg_temp.check(public.bridge_apply_merge_ops('{"a":{"z":1}}', '[{"o":"obj","p":["a"]}]') = '{"a":{"z":1}}', 'obj keeps object');
select pg_temp.check(public.bridge_apply_merge_ops('{"admins":["A@x.com"]}',
  '[{"o":"union","p":["admins"],"v":["a@X.com","b@x.com"],"ci":true}]') = '{"admins":["A@x.com","b@x.com"]}', 'case-insensitive union');
select pg_temp.check(public.bridge_apply_merge_ops('{"l":[1,2,3,2]}', '[{"o":"remove","p":["l"],"v":[2]}]') = '{"l":[1,3]}', 'remove all copies');
select pg_temp.check(public.bridge_apply_merge_ops('{}', '[{"o":"remove","p":["l"],"v":[2]}]') = '{"l":[]}', 'remove on missing gives []');
select pg_temp.check(public.bridge_apply_merge_ops('{"l":[{"a":1}]}', '[{"o":"union","p":["l"],"v":[{"a":1},{"a":2}]}]') = '{"l":[{"a":1},{"a":2}]}', 'object union');

set role authenticated;

-- Conditional reads
select pg_temp.as_user('team@x.com');
create temp table r as select public.bridge_get_doc('college_system_data', 'b1', 'settings') as v;
select pg_temp.check((select (v->>'exists')::boolean and v->'data'->>'examCollegeName' = 'Bridge College' and length(v->>'hash') = 32 from r), 'member reads doc with hash');
select pg_temp.check((public.bridge_get_doc('college_system_data', 'b1', 'settings', (select v->>'hash' from r)) ->> 'unchanged')::boolean
  and not (public.bridge_get_doc('college_system_data', 'b1', 'settings', (select v->>'hash' from r)) ? 'data'), 'same hash: no data sent');
select pg_temp.check((public.bridge_get_doc('college_system_data', 'b1', 'settings', 'stale') ? 'data'), 'stale hash: data sent');
select pg_temp.check(public.bridge_get_doc('college_system_data', 'b1', 'settings', null, array['nested']) -> 'data' = '{"nested":{"a":1,"b":2}}', 'field projection');
select pg_temp.check((public.bridge_get_doc('college_system_data', 'b2', 'staff') ->> 'exists') = 'false', 'RLS: other college invisible');
select pg_temp.check((public.bridge_get_doc('college_system_data', 'b1', 'nope') ->> 'exists') = 'false', 'missing doc');
select pg_temp.check((public.bridge_get_doc('colleges', null, 'b1') -> 'data' ->> 'examCollegeName') = 'Bridge College', 'unscoped table read');
do $$ begin
    perform public.bridge_get_doc('college_members', 'b1', 'x');
    raise exception 'TEST FAILED: non-whitelisted table accepted';
exception when insufficient_privilege then raise notice 'ok - non-whitelisted table refused';
end $$;

-- Merge writes
select pg_temp.as_user('boss@x.com');
select pg_temp.check((public.bridge_merge_doc('college_system_data', 'b1', 'settings',
  '[{"o":"set","p":["examRoomConfig"],"v":"{}"},{"o":"set","p":["nested","b"],"v":3}]') ->> 'changed')::boolean, 'admin merge changes doc');
select pg_temp.check((public.bridge_get_doc('college_system_data', 'b1', 'settings') -> 'data')
  = '{"examCollegeName":"Bridge College","examCollegeLogo":"data:image/png;base64,AAAA","nested":{"a":1,"b":3},"examRoomConfig":"{}"}', 'untouched fields kept');
select pg_temp.check((public.bridge_merge_doc('college_system_data', 'b1', 'settings',
  '[{"o":"set","p":["nested","b"],"v":3}]') ->> 'changed') = 'false', 'no-op merge not written');
select pg_temp.check((public.bridge_merge_doc('college_system_data', 'b1', 'allocation',
  '[{"o":"set","p":["examScribeList"],"v":"[]"}]') ->> 'created')::boolean, 'merge creates missing doc');
select pg_temp.check((public.bridge_merge_doc('exam_sessions', 'b1', 's1',
  '[{"o":"set","p":["meta","examTimestamp"],"v":1781481600000}]', true) ->> 'ok')::boolean, 'update session meta');
reset role;
select pg_temp.check((select exam_timestamp = 1781481600000 from exam_sessions where session_id = 's1'), 'exam_timestamp column kept in step');
set role authenticated;
select pg_temp.as_user('boss@x.com');
do $$ begin
    perform public.bridge_merge_doc('college_system_data', 'b1', 'ghost', '[{"o":"set","p":["a"],"v":1}]', true);
    raise exception 'TEST FAILED: update of missing doc accepted';
exception when no_data_found then raise notice 'ok - update of missing doc raises';
end $$;
select pg_temp.check((public.bridge_merge_doc('colleges', null, 'b1',
  '[{"o":"union","p":["allowedUsers"],"v":["new@x.com"],"ci":true}]', true) ->> 'changed')::boolean, 'arrayUnion on college root');
select pg_temp.check((select (public.bridge_get_doc('colleges', null, 'b1') -> 'data' -> 'allowedUsers') = '["boss@x.com","Team@x.com","new@x.com"]'), 'root list updated');

-- Faculty (staff, not admin) cannot write system data
select pg_temp.as_user('fac@x.com');
select pg_temp.check((public.bridge_merge_doc('college_system_data', 'b1', 'settings',
  '[{"o":"set","p":["examCollegeName"],"v":"Hacked"}]', true) ->> 'denied')::boolean, 'read-only user update is ignored (old behaviour)');
do $$ begin
    perform public.bridge_merge_doc('college_system_data', 'b1', 'settings', '[{"o":"set","p":["examCollegeName"],"v":"Hacked"}]', false);
    raise exception 'TEST FAILED: read-only user merge accepted';
exception when insufficient_privilege then raise notice 'ok - read-only user merge refused';
end $$;
do $$ begin
    perform public.bridge_merge_doc('college_system_data', 'b2', 'operations', '[{"o":"set","p":["x"],"v":1}]', false);
    raise exception 'TEST FAILED: cross-college insert accepted';
exception when insufficient_privilege then raise notice 'ok - cross-college write refused by RLS';
end $$;
select pg_temp.check((public.bridge_get_doc('college_system_data', 'b1', 'settings') -> 'data' ->> 'examCollegeName') = 'Bridge College', 'doc unchanged after refused writes');

-- Public seating keeps its college_id column
select pg_temp.as_user('boss@x.com');
select pg_temp.check((public.bridge_merge_doc('public_seating', null, 'b1',
  '[{"o":"set","p":["collegeId"],"v":"b1"},{"o":"set","p":["sessions"],"v":{}}]') ->> 'ok')::boolean, 'public seating index merge');
reset role;
select pg_temp.check((select college_id = 'b1' from public_seating where doc_id = 'b1'), 'public_seating.college_id set');
