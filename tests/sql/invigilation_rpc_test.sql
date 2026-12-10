-- Run against a scratch Postgres loaded with supabase/schema.sql + migrations 001 & 002
-- (see tests/sql/run.sh). Every check raises an exception on failure.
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

-- Fixtures (as superuser, bypassing RLS)
insert into public.colleges (id, data) values
  ('c1', '{"allowedUsers":["Admin@x.com"],"examCollegeName":"Test College"}');
insert into public.college_system_data (college_id, doc_id, data) values
  ('c1', 'staff', jsonb_build_object('examStaffData', '[{"email":"fac1@x.com"},{"email":"Fac2@x.com"},{"email":"fac3@x.com"}]'));
insert into public.slots_daily (college_id, shard_id, data) values
  ('c1', '2026-12-15', jsonb_build_object('data',
     '{"15.12.2026 | 09:30 AM":{"required":2,"assigned":[],"unavailable":[],"isLocked":false},
       "15.12.2026 | 02:00 PM":{"required":1,"assigned":["admin@x.com"],"unavailable":[],"isLocked":true,"assignmentMeta":{"admin@x.com":{"source":"ADMIN"}}}}',
     'lastUpdated', '2026-12-01T00:00:00Z'));

select pg_temp.check((select count(*) = 1 from college_members where email = 'admin@x.com' and role = 'admin'), 'admin membership backfilled');
select pg_temp.check((select count(*) = 3 from college_members where role = 'staff'), 'staff membership backfilled from staff doc (case-folded)');

set role authenticated;

-- Helpers
create or replace function pg_temp.vol(em text, k text) returns jsonb language plpgsql as $$
begin
    perform pg_temp.as_user(em);
    return public.invig_apply_slot_ops('c1', '2026-12-15', k, jsonb_build_array(
        jsonb_build_object('op','arr_add','field','assigned','id',em,'value',em),
        jsonb_build_object('op','map_set','field','assignmentMeta','key',em,'value',jsonb_build_object('source','VOLUNTEER'))));
end $$;

select pg_temp.check((pg_temp.vol('fac1@x.com', '15.12.2026 | 09:30 AM') ->> 'ok')::boolean, 'fac1 volunteers');
select pg_temp.check((pg_temp.vol('fac1@x.com', '15.12.2026 | 09:30 AM') ->> 'changed') = 'false', 'double volunteer is a no-op');
select pg_temp.check((pg_temp.vol('Fac2@x.com', '15.12.2026 | 09:30 AM') ->> 'ok')::boolean, 'fac2 volunteers (mixed case)');
select pg_temp.check((pg_temp.vol('fac3@x.com', '15.12.2026 | 09:30 AM') ->> 'code') = 'SLOT_FULL', 'fac3 rejected: slot full');
select pg_temp.check((pg_temp.vol('fac3@x.com', '15.12.2026 | 02:00 PM') ->> 'code') = 'LOCKED', 'fac3 rejected: locked slot');
select pg_temp.check((pg_temp.vol('fac3@x.com', '01.01.2027 | 09:30 AM') ->> 'code') = 'SLOT_GONE', 'missing slot rejected');

-- Faculty cannot remove someone else or touch admin fields
select pg_temp.as_user('fac3@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"arr_remove","field":"assigned","id":"fac1@x.com"}]') ->> 'code') = 'EXCHANGE_GONE', 'faculty cannot remove another assignee');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"set","field":"required","value":5}]') ->> 'code') = 'FORBIDDEN', 'faculty cannot change required');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"delete_slot"}]') ->> 'code') = 'FORBIDDEN', 'faculty cannot delete slot');

-- Exchange flow on the 09:30 slot
select pg_temp.as_user('fac1@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"arr_add","field":"exchangeRequests","id":"fac1@x.com","value":"fac1@x.com"}]') ->> 'ok')::boolean, 'fac1 posts for exchange');
select pg_temp.as_user('fac3@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM', '[
   {"op":"arr_remove","field":"assigned","id":"fac1@x.com"},
   {"op":"arr_remove","field":"exchangeRequests","id":"fac1@x.com"},
   {"op":"arr_add","field":"assigned","id":"fac3@x.com","value":"fac3@x.com"},
   {"op":"map_set","field":"assignmentMeta","key":"fac3@x.com","value":{"source":"EXCHANGE"}}]') ->> 'ok')::boolean, 'fac3 accepts exchange');
select pg_temp.check(
   (select (public.invig_shard_map(data) -> '15.12.2026 | 09:30 AM' -> 'assigned') = '["Fac2@x.com","fac3@x.com"]'::jsonb
    from slots_daily where shard_id = '2026-12-15'), 'assigned list after exchange');
-- Cancel rules
select pg_temp.as_user('admin@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 02:00 PM', '[
   {"op":"arr_add","field":"assigned","id":"fac1@x.com","value":"fac1@x.com"},
   {"op":"map_set","field":"assignmentMeta","key":"fac1@x.com","value":{"source":"ADMIN"}},
   {"op":"set","field":"isLocked","value":false}]') ->> 'ok')::boolean, 'admin posts fac1 and unlocks');
select pg_temp.as_user('fac1@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 02:00 PM',
   '[{"op":"arr_remove","field":"assigned","id":"fac1@x.com"}]') ->> 'code') = 'ADMIN_POSTED', 'admin-posted duty cannot be cancelled');
select pg_temp.as_user('fac2@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"arr_remove","field":"assigned","id":"fac2@x.com"},{"op":"arr_remove","field":"exchangeRequests","id":"fac2@x.com"}]') ->> 'ok')::boolean, 'volunteer can cancel own duty');

select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM', '[
   {"op":"arr_remove","field":"assigned","id":"fac1@x.com"},
   {"op":"arr_remove","field":"exchangeRequests","id":"fac1@x.com"},
   {"op":"arr_add","field":"assigned","id":"fac2@x.com","value":"fac2@x.com"}]') ->> 'code') = 'EXCHANGE_GONE', 'second taker gets EXCHANGE_GONE');

-- Unavailability (object entries keyed by email)
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"arr_add","field":"unavailable","id":"fac2@x.com","value":{"email":"fac2@x.com","reason":"OD"}}]') ->> 'ok')::boolean, 'mark self unavailable');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"arr_add","field":"unavailable","id":"fac1@x.com","value":{"email":"fac1@x.com","reason":"OD"}}]') ->> 'code') = 'FORBIDDEN', 'cannot mark others unavailable');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"arr_remove","field":"unavailable","id":"FAC2@x.com"}]') -> 'slot' -> 'unavailable') = '[]'::jsonb, 'mark self available (case-insensitive)');

-- Admin lock
select pg_temp.as_user('admin@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM',
   '[{"op":"set","field":"isAdminLocked","value":true}]') ->> 'ok')::boolean, 'admin locks slot');
select pg_temp.check((pg_temp.vol('fac1@x.com', '15.12.2026 | 09:30 AM') ->> 'code') = 'ADMIN_LOCKED', 'admin-locked slot rejects volunteers');

-- Admin create & delete, shard cleanup
select pg_temp.as_user('admin@x.com');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-20','20.12.2026 | 09:30 AM',
   '[{"op":"set","field":"required","value":3},{"op":"set","field":"assigned","value":[]}]') ->> 'ok')::boolean, 'admin creates slot in new shard');
select pg_temp.check((select count(*) = 1 from slots_daily where shard_id = '2026-12-20'), 'new shard row exists');
select pg_temp.check((public.invig_apply_slot_ops('c1','2026-12-20','20.12.2026 | 09:30 AM', '[{"op":"delete_slot"}]') ->> 'ok')::boolean, 'admin deletes slot');
select pg_temp.check((select count(*) = 0 from slots_daily where shard_id = '2026-12-20'), 'empty shard row removed');
select pg_temp.check(
   (select jsonb_typeof(data -> 'data') = 'string' and data ? 'lastUpdated' from slots_daily where shard_id = '2026-12-15'),
   'shard keeps client format {data: string, lastUpdated}');

-- Outsider
select pg_temp.as_user('stranger@y.com');
do $$ begin
    perform public.invig_apply_slot_ops('c1','2026-12-15','15.12.2026 | 09:30 AM', '[{"op":"arr_add","field":"assigned","id":"stranger@y.com","value":"stranger@y.com"}]');
    raise exception 'TEST FAILED: outsider allowed';
exception when insufficient_privilege then raise notice 'ok - outsider rejected';
end $$;

-- Advance unavailability
select pg_temp.as_user('fac1@x.com');
select pg_temp.check((public.invig_apply_advance_unav_ops('c1',
   '[{"op":"add","date":"20.12.2026","session":"FN","id":"fac1@x.com","value":{"email":"fac1@x.com","reason":"Leave"}}]') ->> 'ok')::boolean, 'faculty adds own advance leave');
select pg_temp.as_user('fac3@x.com');
select pg_temp.check((public.invig_apply_advance_unav_ops('c1',
   '[{"op":"add","date":"20.12.2026","session":"FN","id":"fac3@x.com","value":{"email":"fac3@x.com","reason":"OD"}}]') -> 'dates' -> '20.12.2026' -> 'FN') =
   '[{"email":"fac1@x.com","reason":"Leave"},{"email":"fac3@x.com","reason":"OD"}]'::jsonb, 'concurrent faculty leave entries both kept');
select pg_temp.check((public.invig_apply_advance_unav_ops('c1',
   '[{"op":"remove","date":"20.12.2026","session":"FN","id":"fac1@x.com"}]') ->> 'code') = 'FORBIDDEN', 'faculty cannot remove others leave');
select pg_temp.as_user('admin@x.com');
select pg_temp.check((public.invig_apply_advance_unav_ops('c1',
   '[{"op":"remove","date":"20.12.2026","session":"FN","id":"fac1@x.com"}]') -> 'dates' -> '20.12.2026' -> 'FN') =
   '[{"email":"fac3@x.com","reason":"OD"}]'::jsonb, 'admin removes leave');
select pg_temp.check((select jsonb_typeof(data -> 'invigAdvanceUnavailability') = 'string' from college_system_data where doc_id = 'slots'), 'advance unav stored as JSON string');

-- RLS after migration 002: faculty direct writes blocked, reads allowed
select pg_temp.as_user('fac1@x.com');
select pg_temp.check((select count(*) = 1 from slots_daily), 'faculty can read slots');
update slots_daily set data = '{}' where college_id = 'c1';
select pg_temp.check((select public.invig_shard_map(data) <> '{}'::jsonb from slots_daily where shard_id = '2026-12-15'), 'faculty direct slot update blocked');
do $$ begin
    update college_system_data set data = '{}' where doc_id = 'staff';
    if found then raise exception 'TEST FAILED: faculty updated staff doc'; end if;
    raise notice 'ok - faculty cannot update staff doc';
end $$;
select pg_temp.check((select count(*) = 1 from college_system_data where doc_id = 'staff'), 'faculty can read staff doc');
select pg_temp.as_user('stranger@y.com');
select pg_temp.check((select count(*) = 0 from slots_daily), 'outsider sees no slots');

-- Membership trigger
select pg_temp.as_user('admin@x.com');
update college_system_data set data = jsonb_build_object('examStaffData', '[{"email":"fac1@x.com"},{"email":"new4@x.com"}]') where doc_id = 'staff' and college_id = 'c1';
reset role;
select pg_temp.check((select count(*) = 1 from college_members where email = 'new4@x.com' and role = 'staff'), 'trigger adds new staff member');
select pg_temp.check((select count(*) = 0 from college_members where email = 'fac3@x.com'), 'trigger removes deleted staff member');
