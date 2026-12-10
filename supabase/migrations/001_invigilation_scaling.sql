-- ============================================================================
-- Migration 001 — Invigilation scaling for ~100 faculty on Supabase Free Tier
-- ----------------------------------------------------------------------------
-- Safe to run BEFORE deploying the matching app version (non-breaking):
--   1. college_members: indexed membership table kept in sync by triggers, so
--      RLS checks no longer re-parse the whole staff JSON on every row/event.
--   2. Faster RLS policies (membership evaluated once per statement).
--   3. Atomic slot RPC  public.invig_apply_slot_ops(...)
--      Atomic advance-unavailability RPC public.invig_apply_advance_unav_ops(...)
--      Both lock the row, apply only the requested change, enforce faculty
--      rules (lock / admin-lock / capacity / exchange validity) server-side.
--
-- Re-runnable. Run in the Supabase SQL editor after supabase/schema.sql.
-- Then deploy the app, then run 002_restrict_faculty_direct_writes.sql.
-- ============================================================================

-- 1. MEMBERSHIP TABLE ---------------------------------------------------------
create table if not exists public.college_members (
    college_id text not null references public.colleges(id) on delete cascade,
    email text not null,
    role text not null check (role in ('admin', 'staff')),
    primary key (college_id, email, role)
);

create index if not exists idx_college_members_email on public.college_members (email, college_id);

alter table public.college_members enable row level security;

-- Extracts lower-cased emails from a staff list stored either as a JSON array
-- or as a JSON *string* containing an array (legacy examStaffData format).
create or replace function public.staff_emails_from(val jsonb)
returns setof text
language plpgsql
immutable
as $$
declare
    arr jsonb := val;
begin
    if arr is null then
        return;
    end if;
    if jsonb_typeof(arr) = 'string' then
        begin
            arr := (arr #>> '{}')::jsonb;
        exception when others then
            return;
        end;
    end if;
    if arr is null or jsonb_typeof(arr) <> 'array' then
        return;
    end if;
    return query
        select distinct lower(btrim(elem ->> 'email'))
        from jsonb_array_elements(arr) as elem
        where jsonb_typeof(elem) = 'object'
          and coalesce(btrim(elem ->> 'email'), '') <> '';
end;
$$;

create or replace function public.email_list_from(val jsonb)
returns setof text
language sql
immutable
as $$
    select distinct lower(btrim(x))
    from jsonb_array_elements_text(
        case when jsonb_typeof(val) = 'array' then val else '[]'::jsonb end
    ) as x
    where coalesce(btrim(x), '') <> '';
$$;

create or replace function public.rebuild_college_members(cid text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
    c_data jsonb;
    s_data jsonb;
begin
    if cid is null then
        return;
    end if;

    select data into c_data from public.colleges where id = cid;

    delete from public.college_members where college_id = cid;
    if c_data is null then
        return;
    end if;

    select data into s_data
    from public.college_system_data
    where college_id = cid and doc_id = 'staff';

    insert into public.college_members (college_id, email, role)
    select cid, e, 'admin'
    from (
        select public.email_list_from(c_data -> 'allowedUsers') as e
        union
        select public.email_list_from(c_data -> 'admins')
    ) a
    where e is not null and e <> ''
    on conflict do nothing;

    insert into public.college_members (college_id, email, role)
    select cid, e, 'staff'
    from (
        select public.email_list_from(c_data -> 'staffAccessList') as e
        union
        select public.staff_emails_from(c_data -> 'examStaffData')
        union
        select public.staff_emails_from(s_data -> 'examStaffData')
    ) s
    where e is not null and e <> ''
    on conflict do nothing;
end;
$$;

create or replace function public.trg_colleges_members_sync()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    if tg_op = 'INSERT'
       or old.data -> 'allowedUsers' is distinct from new.data -> 'allowedUsers'
       or old.data -> 'admins' is distinct from new.data -> 'admins'
       or old.data -> 'staffAccessList' is distinct from new.data -> 'staffAccessList'
       or old.data -> 'examStaffData' is distinct from new.data -> 'examStaffData' then
        perform public.rebuild_college_members(new.id);
    end if;
    return null;
end;
$$;

drop trigger if exists colleges_members_sync on public.colleges;
create trigger colleges_members_sync
    after insert or update on public.colleges
    for each row execute function public.trg_colleges_members_sync();

create or replace function public.trg_staff_doc_members_sync()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    if tg_op = 'DELETE' then
        if old.doc_id = 'staff' then
            perform public.rebuild_college_members(old.college_id);
        end if;
        return null;
    end if;
    if new.doc_id = 'staff'
       and (tg_op = 'INSERT' or old.data -> 'examStaffData' is distinct from new.data -> 'examStaffData') then
        perform public.rebuild_college_members(new.college_id);
    end if;
    return null;
end;
$$;

drop trigger if exists staff_doc_members_sync on public.college_system_data;
create trigger staff_doc_members_sync
    after insert or update or delete on public.college_system_data
    for each row execute function public.trg_staff_doc_members_sync();

-- Backfill for existing colleges.
do $$
declare
    r record;
begin
    for r in select id from public.colleges loop
        perform public.rebuild_college_members(r.id);
    end loop;
end $$;

-- 2. FAST MEMBERSHIP HELPERS --------------------------------------------------
-- Same names/semantics as before, now backed by an indexed lookup.
create or replace function public.is_college_admin(cid text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select public.auth_email() <> ''
       and (
            public.is_super_admin()
            or exists (
                select 1 from public.college_members m
                where m.college_id = cid and m.email = public.auth_email() and m.role = 'admin'
            )
       );
$$;

create or replace function public.is_college_staff(cid text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select public.auth_email() <> ''
       and exists (
            select 1 from public.college_members m
            where m.college_id = cid and m.email = public.auth_email() and m.role = 'staff'
       );
$$;

create or replace function public.is_college_member(cid text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select public.auth_email() <> ''
       and (
            public.is_super_admin()
            or exists (
                select 1 from public.college_members m
                where m.college_id = cid and m.email = public.auth_email()
            )
       );
$$;

-- Set-returning variants used as `col = any ((select ...))` so Postgres runs
-- them ONCE per statement (InitPlan) instead of once per row / realtime event.
create or replace function public.my_college_ids()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
    select case
        when public.auth_email() = '' then array[]::text[]
        when public.is_super_admin() then coalesce((select array_agg(id) from public.colleges), array[]::text[])
        else coalesce((
            select array_agg(distinct m.college_id)
            from public.college_members m
            where m.email = public.auth_email()
        ), array[]::text[])
    end;
$$;

create or replace function public.my_admin_college_ids()
returns text[]
language sql
stable
security definer
set search_path = public
as $$
    select case
        when public.auth_email() = '' then array[]::text[]
        when public.is_super_admin() then coalesce((select array_agg(id) from public.colleges), array[]::text[])
        else coalesce((
            select array_agg(distinct m.college_id)
            from public.college_members m
            where m.email = public.auth_email() and m.role = 'admin'
        ), array[]::text[])
    end;
$$;

drop policy if exists "college_members_select" on public.college_members;
create policy "college_members_select" on public.college_members
    for select to authenticated
    using (email = public.auth_email() or college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

-- 3. FASTER RLS POLICIES (same rules as schema.sql, statement-level evaluation)
drop policy if exists "colleges_select" on public.colleges;
create policy "colleges_select" on public.colleges
    for select to authenticated
    using (id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "colleges_update" on public.colleges;
create policy "colleges_update" on public.colleges
    for update to authenticated
    using (id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])))
    with check (id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "colleges_delete" on public.colleges;
create policy "colleges_delete" on public.colleges
    for delete to authenticated
    using (id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "system_data_select" on public.college_system_data;
create policy "system_data_select" on public.college_system_data
    for select
    using (
        doc_id = 'settings'
        or (auth.role() = 'authenticated' and college_id = any (coalesce((select public.my_college_ids()), array[]::text[])))
    );

drop policy if exists "system_data_insert" on public.college_system_data;
create policy "system_data_insert" on public.college_system_data
    for insert to authenticated
    with check (
        college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[]))
        or (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])) and doc_id in ('slots', 'staff'))
    );

drop policy if exists "system_data_update" on public.college_system_data;
create policy "system_data_update" on public.college_system_data
    for update to authenticated
    using (
        college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[]))
        or (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])) and doc_id in ('slots', 'staff'))
    )
    with check (
        college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[]))
        or (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])) and doc_id in ('slots', 'staff'))
    );

drop policy if exists "system_data_delete" on public.college_system_data;
create policy "system_data_delete" on public.college_system_data
    for delete to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "exam_sessions_select" on public.exam_sessions;
create policy "exam_sessions_select" on public.exam_sessions
    for select to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "exam_sessions_write" on public.exam_sessions;
create policy "exam_sessions_write" on public.exam_sessions
    for all to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "session_students_select" on public.session_students;
create policy "session_students_select" on public.session_students
    for select to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "session_students_write" on public.session_students;
create policy "session_students_write" on public.session_students
    for all to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "slots_daily_all" on public.slots_daily;
create policy "slots_daily_all" on public.slots_daily
    for all to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "legacy_slots_data_all" on public.legacy_slots_data;
create policy "legacy_slots_data_all" on public.legacy_slots_data
    for all to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "legacy_data_chunks_all" on public.legacy_data_chunks;
create policy "legacy_data_chunks_all" on public.legacy_data_chunks
    for all to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "activity_logs_select" on public.activity_logs;
create policy "activity_logs_select" on public.activity_logs
    for select to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "activity_logs_insert" on public.activity_logs;
create policy "activity_logs_insert" on public.activity_logs
    for insert to authenticated
    with check (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "activity_logs_delete" on public.activity_logs;
create policy "activity_logs_delete" on public.activity_logs
    for delete to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "live_presence_select" on public.live_presence;
create policy "live_presence_select" on public.live_presence
    for select to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));

drop policy if exists "live_presence_write" on public.live_presence;
create policy "live_presence_write" on public.live_presence
    for all to authenticated
    using (
        college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[]))
        or (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])) and lower(doc_id) = (select public.auth_email()))
    )
    with check (
        college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[]))
        or (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])) and lower(doc_id) = (select public.auth_email()))
    );

-- 4. ATOMIC SLOT OPERATIONS ---------------------------------------------------
-- Identity of an array element: a string (email) or an object's `email`,
-- compared case-insensitively. Other values are matched by jsonb equality.
create or replace function public.invig_item_id(item jsonb)
returns text
language sql
immutable
as $$
    select case jsonb_typeof(item)
        when 'string' then lower(btrim(item #>> '{}'))
        when 'object' then
            case when jsonb_typeof(item -> 'email') = 'string' then lower(btrim(item ->> 'email')) else null end
        else null
    end;
$$;

create or replace function public.invig_item_matches(elem jsonb, op jsonb)
returns boolean
language sql
immutable
as $$
    select case
        when jsonb_typeof(op -> 'id') = 'string' then public.invig_item_id(elem) = lower(btrim(op ->> 'id'))
        else elem = (op -> 'value')
    end;
$$;

create or replace function public.invig_truthy(val jsonb)
returns boolean
language sql
immutable
as $$
    select coalesce(val = 'true'::jsonb or (jsonb_typeof(val) = 'string' and lower(val #>> '{}') = 'true'), false);
$$;

create or replace function public.invig_email_set(arr jsonb)
returns text[]
language sql
immutable
as $$
    select coalesce(array_agg(distinct public.invig_item_id(e)) filter (where public.invig_item_id(e) is not null), array[]::text[])
    from jsonb_array_elements(case when jsonb_typeof(arr) = 'array' then arr else '[]'::jsonb end) as e;
$$;

-- Applies a list of ops to one slot object. Returns NULL when the slot is deleted.
-- Ops: set{field,value} unset{field} arr_add{field,value,id?} arr_remove{field,id?|value}
--      map_set{field,key,value} map_unset{field,key} delete_slot{}
create or replace function public.invig_apply_ops_to_slot(slot jsonb, ops jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
    s jsonb := coalesce(slot, '{}'::jsonb);
    op jsonb;
    f text;
    arr jsonb;
    obj jsonb;
begin
    if ops is null or jsonb_typeof(ops) <> 'array' then
        return s;
    end if;
    for op in select value from jsonb_array_elements(ops) loop
        f := op ->> 'field';
        case op ->> 'op'
            when 'delete_slot' then
                return null;
            when 'set' then
                s := s || jsonb_build_object(f, op -> 'value');
            when 'unset' then
                s := s - f;
            when 'arr_add', 'arr_remove' then
                arr := case when jsonb_typeof(s -> f) = 'array' then s -> f else '[]'::jsonb end;
                select coalesce(jsonb_agg(e order by ord), '[]'::jsonb) into arr
                from jsonb_array_elements(arr) with ordinality as t(e, ord)
                where not public.invig_item_matches(e, op);
                if op ->> 'op' = 'arr_add' then
                    arr := arr || jsonb_build_array(op -> 'value');
                end if;
                s := s || jsonb_build_object(f, arr);
            when 'map_set' then
                obj := case when jsonb_typeof(s -> f) = 'object' then s -> f else '{}'::jsonb end;
                s := s || jsonb_build_object(f, obj || jsonb_build_object(op ->> 'key', op -> 'value'));
            when 'map_unset' then
                obj := case when jsonb_typeof(s -> f) = 'object' then s -> f else '{}'::jsonb end;
                s := s || jsonb_build_object(f, obj - (op ->> 'key'));
            else
                raise exception 'INVALID_OP: %', op ->> 'op' using errcode = '22023';
        end case;
    end loop;
    return s;
end;
$$;

-- Faculty (non-admin) rule check. Returns NULL when allowed, else an error code.
create or replace function public.invig_check_faculty_slot_ops(em text, before jsonb, after jsonb, ops jsonb)
returns text
language plpgsql
immutable
as $$
declare
    op jsonb;
    kind text;
    f text;
    target text;
    before_assigned text[] := public.invig_email_set(before -> 'assigned');
    after_assigned text[] := public.invig_email_set(after -> 'assigned');
    before_xr text[] := public.invig_email_set(before -> 'exchangeRequests');
    after_xr text[] := public.invig_email_set(after -> 'exchangeRequests');
    before_unav text[] := public.invig_email_set(before -> 'unavailable');
    after_unav text[] := public.invig_email_set(after -> 'unavailable');
    removed_others text[];
    added_self boolean;
    removed_self boolean;
    is_locked boolean := public.invig_truthy(before -> 'isLocked');
    is_admin_locked boolean := public.invig_truthy(before -> 'isAdminLocked');
    req_txt text := before ->> 'required';
    req int := 0;
    my_source text;
    stale_exchange boolean := false;
begin
    if before is null then
        return 'SLOT_GONE';
    end if;
    if after is null then
        return 'FORBIDDEN';
    end if;

    for op in select value from jsonb_array_elements(ops) loop
        kind := op ->> 'op';
        f := op ->> 'field';
        if kind in ('arr_add', 'arr_remove') and f in ('assigned', 'exchangeRequests', 'unavailable', 'volunteers') then
            target := lower(btrim(coalesce(op ->> 'id', public.invig_item_id(op -> 'value'), '')));
            if target = '' then
                return 'FORBIDDEN';
            end if;
            if kind = 'arr_add' and public.invig_item_id(op -> 'value') is distinct from target then
                return 'FORBIDDEN';
            end if;
            if target = em then
                continue;
            end if;
            -- Taking over a duty someone posted for exchange.
            if kind = 'arr_remove' and f in ('assigned', 'exchangeRequests') and target = any (before_xr) then
                continue;
            end if;
            -- Cleaning a stale exchange request whose owner is no longer assigned.
            if kind = 'arr_remove' and f = 'exchangeRequests' and not (target = any (before_assigned)) then
                continue;
            end if;
            -- Taking over an exchange that someone else already accepted (no-op removal).
            if kind = 'arr_remove' and f = 'assigned' then
                if target = any (before_assigned) then
                    return 'EXCHANGE_GONE';
                end if;
                stale_exchange := true;
                continue;
            end if;
            return 'FORBIDDEN';
        elsif kind in ('map_set', 'map_unset') and f = 'assignmentMeta' then
            if lower(btrim(coalesce(op ->> 'key', ''))) = em then
                continue;
            end if;
            if kind = 'map_unset' and lower(btrim(coalesce(op ->> 'key', ''))) = any (before_xr) then
                continue;
            end if;
            return 'FORBIDDEN';
        else
            return 'FORBIDDEN';
        end if;
    end loop;

    select coalesce(array_agg(x), array[]::text[]) into removed_others
    from unnest(before_assigned) as x
    where x <> em and not (x = any (after_assigned));

    added_self := em = any (after_assigned) and not (em = any (before_assigned));
    removed_self := em = any (before_assigned) and not (em = any (after_assigned));

    if cardinality(removed_others) > 0 and not added_self then
        return 'FORBIDDEN';
    end if;

    if stale_exchange and added_self then
        return 'EXCHANGE_GONE';
    end if;

    if req_txt ~ '^\s*\d+\s*$' then
        req := req_txt::int;
    end if;

    if added_self then
        if is_admin_locked then
            return 'ADMIN_LOCKED';
        end if;
        if cardinality(removed_others) = 0 then
            if is_locked then
                return 'LOCKED';
            end if;
            if req > 0 and cardinality(after_assigned) > greatest(req, cardinality(before_assigned)) then
                return 'SLOT_FULL';
            end if;
        elsif cardinality(after_assigned) > cardinality(before_assigned) then
            return 'SLOT_FULL';
        end if;
    end if;

    if removed_self and not added_self then
        if is_locked then
            return 'LOCKED';
        end if;
        select coalesce(value ->> 'source', '') into my_source
        from jsonb_each(case when jsonb_typeof(before -> 'assignmentMeta') = 'object' then before -> 'assignmentMeta' else '{}'::jsonb end)
        where lower(btrim(key)) = em
        limit 1;
        if upper(coalesce(my_source, '')) in ('ADMIN', 'AUTO') then
            return 'ADMIN_POSTED';
        end if;
    end if;

    -- Posting own duty for exchange
    if em = any (after_xr) and not (em = any (before_xr)) then
        if is_admin_locked then
            return 'ADMIN_LOCKED';
        end if;
        if not (em = any (after_assigned)) then
            return 'NOT_ASSIGNED';
        end if;
    end if;

    -- Withdrawing an exchange request (while keeping the duty)
    if em = any (before_xr) and not (em = any (after_xr)) and em = any (after_assigned) and is_admin_locked then
        return 'ADMIN_LOCKED';
    end if;

    -- Marking self unavailable
    if em = any (after_unav) and not (em = any (before_unav)) and is_admin_locked then
        return 'ADMIN_LOCKED';
    end if;

    return null;
end;
$$;

create or replace function public.invig_now_iso()
returns text
language sql
stable
as $$
    select to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
$$;

create or replace function public.invig_shard_map(row_data jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
    inner_val jsonb := row_data -> 'data';
    parsed jsonb;
begin
    if inner_val is null then
        return '{}'::jsonb;
    end if;
    if jsonb_typeof(inner_val) = 'object' then
        return inner_val;
    end if;
    if jsonb_typeof(inner_val) = 'string' then
        begin
            parsed := nullif(inner_val #>> '{}', '')::jsonb;
        exception when others then
            raise exception 'CORRUPT_SHARD' using errcode = '22P02';
        end;
        if parsed is null then
            return '{}'::jsonb;
        end if;
        if jsonb_typeof(parsed) <> 'object' then
            raise exception 'CORRUPT_SHARD' using errcode = '22P02';
        end if;
        return parsed;
    end if;
    return '{}'::jsonb;
end;
$$;

create or replace function public.invig_apply_slot_ops(
    p_college_id text,
    p_shard_id text,
    p_slot_key text,
    p_ops jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    em text := public.auth_email();
    v_is_admin boolean;
    v_row public.slots_daily%rowtype;
    v_map jsonb;
    v_before jsonb;
    v_after jsonb;
    v_code text;
begin
    if em = '' then
        raise exception 'NOT_AUTHENTICATED' using errcode = '28000';
    end if;
    if coalesce(p_college_id, '') = '' or coalesce(p_slot_key, '') = '' then
        raise exception 'INVALID_ARGUMENT' using errcode = '22023';
    end if;
    if p_shard_id is null or p_shard_id !~ '^(\d{1,4}-\d{2}-\d{2}|unknown)$' then
        raise exception 'INVALID_SHARD' using errcode = '22023';
    end if;
    if p_ops is null or jsonb_typeof(p_ops) <> 'array' or jsonb_array_length(p_ops) = 0 or jsonb_array_length(p_ops) > 500 then
        raise exception 'INVALID_OPS' using errcode = '22023';
    end if;

    v_is_admin := public.is_college_admin(p_college_id);
    if not v_is_admin and not public.is_college_member(p_college_id) then
        raise exception 'FORBIDDEN' using errcode = '42501';
    end if;

    select * into v_row
    from public.slots_daily
    where college_id = p_college_id and shard_id = p_shard_id
    for update;

    if not found then
        if not v_is_admin then
            return jsonb_build_object('ok', false, 'code', 'SLOT_GONE', 'slot', null, 'exists', false);
        end if;
        insert into public.slots_daily (college_id, shard_id, data)
        values (p_college_id, p_shard_id, jsonb_build_object('data', '{}'))
        on conflict (college_id, shard_id) do nothing;
        select * into v_row
        from public.slots_daily
        where college_id = p_college_id and shard_id = p_shard_id
        for update;
    end if;

    v_map := public.invig_shard_map(v_row.data);
    v_before := v_map -> p_slot_key;
    v_after := public.invig_apply_ops_to_slot(v_before, p_ops);

    if not v_is_admin then
        v_code := public.invig_check_faculty_slot_ops(em, v_before, v_after, p_ops);
        if v_code is not null then
            return jsonb_build_object('ok', false, 'code', v_code, 'slot', v_before, 'exists', v_before is not null);
        end if;
    end if;

    if v_after is not distinct from v_before then
        return jsonb_build_object('ok', true, 'changed', false, 'slot', v_before, 'exists', v_before is not null);
    end if;

    if v_after is null then
        v_map := v_map - p_slot_key;
    else
        v_map := v_map || jsonb_build_object(p_slot_key, v_after);
    end if;

    if v_map = '{}'::jsonb then
        delete from public.slots_daily
        where college_id = p_college_id and shard_id = p_shard_id;
    else
        update public.slots_daily
        set data = coalesce(v_row.data, '{}'::jsonb)
                   || jsonb_build_object('data', v_map::text, 'lastUpdated', public.invig_now_iso()),
            updated_at = now()
        where college_id = p_college_id and shard_id = p_shard_id;
    end if;

    return jsonb_build_object('ok', true, 'changed', true, 'slot', v_after, 'exists', v_after is not null);
end;
$$;

-- Advance (date-level) unavailability stored in system_data/slots.invigAdvanceUnavailability
-- Ops: { op: 'add'|'remove', date: 'DD.MM.YYYY', session: 'FN'|'AN', id: email, value: entry }
create or replace function public.invig_apply_advance_unav_ops(p_college_id text, p_ops jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
    em text := public.auth_email();
    v_is_admin boolean;
    v_row public.college_system_data%rowtype;
    v_unav jsonb;
    v_orig jsonb;
    op jsonb;
    v_date text;
    v_sess text;
    v_target text;
    arr jsonb;
    v_touched text[] := array[]::text[];
    v_out jsonb := '{}'::jsonb;
    d text;
begin
    if em = '' then
        raise exception 'NOT_AUTHENTICATED' using errcode = '28000';
    end if;
    if p_ops is null or jsonb_typeof(p_ops) <> 'array' or jsonb_array_length(p_ops) = 0 or jsonb_array_length(p_ops) > 500 then
        raise exception 'INVALID_OPS' using errcode = '22023';
    end if;

    v_is_admin := public.is_college_admin(p_college_id);
    if not v_is_admin and not public.is_college_member(p_college_id) then
        raise exception 'FORBIDDEN' using errcode = '42501';
    end if;

    insert into public.college_system_data (college_id, doc_id, data)
    values (p_college_id, 'slots', '{}'::jsonb)
    on conflict (college_id, doc_id) do nothing;

    select * into v_row
    from public.college_system_data
    where college_id = p_college_id and doc_id = 'slots'
    for update;

    begin
        v_unav := case jsonb_typeof(v_row.data -> 'invigAdvanceUnavailability')
            when 'string' then nullif(v_row.data ->> 'invigAdvanceUnavailability', '')::jsonb
            when 'object' then v_row.data -> 'invigAdvanceUnavailability'
            else '{}'::jsonb
        end;
    exception when others then
        raise exception 'CORRUPT_ADVANCE_UNAVAILABILITY' using errcode = '22P02';
    end;
    if v_unav is null or jsonb_typeof(v_unav) <> 'object' then
        v_unav := '{}'::jsonb;
    end if;
    v_orig := v_unav;

    for op in select value from jsonb_array_elements(p_ops) loop
        v_date := op ->> 'date';
        v_sess := op ->> 'session';
        v_target := lower(btrim(coalesce(op ->> 'id', public.invig_item_id(op -> 'value'), '')));
        if coalesce(v_date, '') = '' or v_sess not in ('FN', 'AN') or v_target = '' then
            raise exception 'INVALID_OPS' using errcode = '22023';
        end if;
        if op ->> 'op' not in ('add', 'remove') then
            raise exception 'INVALID_OP: %', op ->> 'op' using errcode = '22023';
        end if;
        if op ->> 'op' = 'add' and public.invig_item_id(op -> 'value') is distinct from v_target then
            raise exception 'INVALID_OPS' using errcode = '22023';
        end if;
        if not v_is_admin and v_target <> em then
            return jsonb_build_object('ok', false, 'code', 'FORBIDDEN');
        end if;

        if jsonb_typeof(v_unav -> v_date) <> 'object' or v_unav -> v_date is null then
            v_unav := v_unav || jsonb_build_object(v_date, jsonb_build_object('FN', '[]'::jsonb, 'AN', '[]'::jsonb));
        end if;
        arr := case when jsonb_typeof(v_unav -> v_date -> v_sess) = 'array' then v_unav -> v_date -> v_sess else '[]'::jsonb end;
        select coalesce(jsonb_agg(e order by ord), '[]'::jsonb) into arr
        from jsonb_array_elements(arr) with ordinality as t(e, ord)
        where public.invig_item_id(e) is distinct from v_target;
        if op ->> 'op' = 'add' then
            arr := arr || jsonb_build_array(op -> 'value');
        end if;
        v_unav := jsonb_set(v_unav, array[v_date, v_sess], arr, true);
        if not (v_date = any (v_touched)) then
            v_touched := v_touched || v_date;
        end if;
    end loop;

    if v_unav is distinct from v_orig then
        update public.college_system_data
        set data = coalesce(v_row.data, '{}'::jsonb)
                   || jsonb_build_object('invigAdvanceUnavailability', v_unav::text),
            updated_at = now()
        where college_id = p_college_id and doc_id = 'slots';
    end if;

    foreach d in array v_touched loop
        v_out := v_out || jsonb_build_object(d, v_unav -> d);
    end loop;

    return jsonb_build_object('ok', true, 'changed', v_unav is distinct from v_orig, 'dates', v_out);
end;
$$;

revoke all on function public.invig_apply_slot_ops(text, text, text, jsonb) from public, anon;
revoke all on function public.invig_apply_advance_unav_ops(text, jsonb) from public, anon;
revoke all on function public.rebuild_college_members(text) from public, anon, authenticated;
grant execute on function public.invig_apply_slot_ops(text, text, text, jsonb) to authenticated;
grant execute on function public.invig_apply_advance_unav_ops(text, jsonb) to authenticated;

-- 5. ACTIVITY LOG RETENTION HELPER (used by the daily cron) -------------------
create index if not exists idx_activity_logs_t on public.activity_logs (t);
