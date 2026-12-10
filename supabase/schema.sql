-- ============================================================================
-- Examon (ExamFlow + Invigilation Portal) — Supabase PostgreSQL Schema & RLS
-- Single-College-Per-Deployment Architecture (Vercel + Marketplace Supabase)
-- Run this once in your Supabase SQL Editor before first deployment/import,
-- then run every file in supabase/migrations/ in order (001, 002, ...).
-- NOTE: re-running this file restores the original (slower) RLS helpers and
-- policies — re-run the migrations afterwards.
-- ============================================================================

-- 1. CORE TABLES
-- ----------------------------------------------------------------------------
create table if not exists public.colleges (
    id text primary key,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
);

create index if not exists idx_colleges_data_gin on public.colleges using gin (data);

create table if not exists public.global_settings (
    doc_id text primary key,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
);

create table if not exists public.college_system_data (
    college_id text not null references public.colleges(id) on delete cascade,
    doc_id text not null,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (college_id, doc_id)
);

create table if not exists public.exam_sessions (
    college_id text not null references public.colleges(id) on delete cascade,
    session_id text not null,
    exam_timestamp bigint,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (college_id, session_id)
);

create index if not exists idx_exam_sessions_college_ts
    on public.exam_sessions (college_id, exam_timestamp);

create table if not exists public.session_students (
    college_id text not null references public.colleges(id) on delete cascade,
    doc_id text not null,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (college_id, doc_id)
);

create table if not exists public.slots_daily (
    college_id text not null references public.colleges(id) on delete cascade,
    shard_id text not null,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (college_id, shard_id)
);

create table if not exists public.legacy_slots_data (
    college_id text not null references public.colleges(id) on delete cascade,
    shard_id text not null,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (college_id, shard_id)
);

create table if not exists public.legacy_data_chunks (
    college_id text not null references public.colleges(id) on delete cascade,
    doc_id text not null,
    chunk_index integer,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now(),
    primary key (college_id, doc_id)
);

create table if not exists public.activity_logs (
    college_id text not null references public.colleges(id) on delete cascade,
    id text not null,
    t timestamptz not null default now(),
    data jsonb not null default '{}'::jsonb,
    primary key (college_id, id)
);

create index if not exists idx_activity_logs_college_t
    on public.activity_logs (college_id, t desc);

create table if not exists public.live_presence (
    college_id text not null references public.colleges(id) on delete cascade,
    doc_id text not null,
    last_seen timestamptz not null default now(),
    data jsonb not null default '{}'::jsonb,
    primary key (college_id, doc_id)
);

create index if not exists idx_live_presence_last_seen
    on public.live_presence (college_id, last_seen desc);

create table if not exists public.public_seating (
    doc_id text primary key,
    college_id text,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
);

create index if not exists idx_public_seating_college
    on public.public_seating (college_id);

create table if not exists public.public_print_queue (
    doc_id text primary key,
    college_id text,
    data jsonb not null default '{}'::jsonb,
    updated_at timestamptz not null default now()
);

-- 2. SECURITY / RLS HELPER FUNCTIONS
-- ----------------------------------------------------------------------------
create or replace function public.auth_email()
returns text
language sql
stable
as $$
    select lower(coalesce(auth.jwt() ->> 'email', ''));
$$;

create or replace function public.jsonb_array_has_email(arr jsonb, target text)
returns boolean
language sql
immutable
as $$
    select case
        when arr is null or jsonb_typeof(arr) <> 'array' or coalesce(target, '') = '' then false
        else exists (
            select 1
            from jsonb_array_elements_text(arr) as elem
            where lower(trim(elem)) = lower(trim(target))
        )
    end;
$$;

create or replace function public.is_super_admin()
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    em text := public.auth_email();
    extra jsonb;
begin
    if em = '' then
        return false;
    end if;
    if em = 'sureshmagnolia@gmail.com' then
        return true;
    end if;
    select data->'emails' into extra
    from public.global_settings
    where doc_id = 'super_admins';
    return public.jsonb_array_has_email(extra, em);
end;
$$;

create or replace function public.is_whitelisted()
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    em text := public.auth_email();
    wl jsonb;
begin
    if em = '' then
        return false;
    end if;
    if public.is_super_admin() then
        return true;
    end if;
    select data->'emails' into wl
    from public.global_settings
    where doc_id = 'whitelist';
    return public.jsonb_array_has_email(wl, em);
end;
$$;

create or replace function public.is_college_admin(cid text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    em text := public.auth_email();
    c_data jsonb;
begin
    if em = '' then
        return false;
    end if;
    if public.is_super_admin() then
        return true;
    end if;
    select data into c_data from public.colleges where id = cid;
    if c_data is null then
        return false;
    end if;
    return public.jsonb_array_has_email(c_data->'allowedUsers', em)
        or public.jsonb_array_has_email(c_data->'admins', em);
end;
$$;

create or replace function public.staff_json_has_email(raw_val text, target text)
returns boolean
language plpgsql
immutable
as $$
declare
    arr jsonb;
begin
    if coalesce(raw_val, '') = '' or coalesce(target, '') = '' then
        return false;
    end if;
    begin
        arr := raw_val::jsonb;
    exception when others then
        return false;
    end;
    if jsonb_typeof(arr) <> 'array' then
        return false;
    end if;
    return exists (
        select 1
        from jsonb_array_elements(arr) as elem
        where lower(trim(coalesce(elem->>'email', ''))) = lower(trim(target))
    );
end;
$$;

create or replace function public.is_college_staff(cid text)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
    em text := public.auth_email();
    c_data jsonb;
    s_data jsonb;
begin
    if em = '' then
        return false;
    end if;
    select data into c_data from public.colleges where id = cid;
    if c_data is not null then
        if public.jsonb_array_has_email(c_data->'staffAccessList', em) then
            return true;
        end if;
        if public.staff_json_has_email(c_data->>'examStaffData', em) then
            return true;
        end if;
    end if;

    select data into s_data
    from public.college_system_data
    where college_id = cid and doc_id = 'staff';

    if s_data is not null and public.staff_json_has_email(s_data->>'examStaffData', em) then
        return true;
    end if;

    return false;
end;
$$;

create or replace function public.is_college_member(cid text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select public.is_college_admin(cid) or public.is_college_staff(cid);
$$;

-- 3. ENABLE RLS & POLICIES
-- ----------------------------------------------------------------------------
alter table public.colleges enable row level security;
alter table public.global_settings enable row level security;
alter table public.college_system_data enable row level security;
alter table public.exam_sessions enable row level security;
alter table public.session_students enable row level security;
alter table public.slots_daily enable row level security;
alter table public.legacy_slots_data enable row level security;
alter table public.legacy_data_chunks enable row level security;
alter table public.activity_logs enable row level security;
alter table public.live_presence enable row level security;
alter table public.public_seating enable row level security;
alter table public.public_print_queue enable row level security;

-- COLLEGES
drop policy if exists "colleges_select" on public.colleges;
create policy "colleges_select" on public.colleges
    for select to authenticated
    using (public.is_college_member(id));

drop policy if exists "colleges_insert" on public.colleges;
create policy "colleges_insert" on public.colleges
    for insert to authenticated
    with check (
        public.is_whitelisted()
        and (
            public.is_super_admin()
            or public.jsonb_array_has_email(data->'allowedUsers', public.auth_email())
        )
    );

drop policy if exists "colleges_update" on public.colleges;
create policy "colleges_update" on public.colleges
    for update to authenticated
    using (public.is_college_admin(id))
    with check (public.is_college_admin(id));

drop policy if exists "colleges_delete" on public.colleges;
create policy "colleges_delete" on public.colleges
    for delete to authenticated
    using (public.is_college_admin(id));

-- GLOBAL SETTINGS (whitelist / super_admins)
drop policy if exists "global_settings_select" on public.global_settings;
create policy "global_settings_select" on public.global_settings
    for select to authenticated
    using (true);

drop policy if exists "global_settings_write" on public.global_settings;
create policy "global_settings_write" on public.global_settings
    for all to authenticated
    using (public.is_super_admin())
    with check (public.is_super_admin());

-- COLLEGE SYSTEM DATA
drop policy if exists "system_data_select" on public.college_system_data;
create policy "system_data_select" on public.college_system_data
    for select
    using (
        doc_id = 'settings'
        or (auth.role() = 'authenticated' and public.is_college_member(college_id))
    );

drop policy if exists "system_data_insert" on public.college_system_data;
create policy "system_data_insert" on public.college_system_data
    for insert to authenticated
    with check (
        public.is_college_admin(college_id)
        or (public.is_college_staff(college_id) and doc_id in ('slots', 'staff'))
    );

drop policy if exists "system_data_update" on public.college_system_data;
create policy "system_data_update" on public.college_system_data
    for update to authenticated
    using (
        public.is_college_admin(college_id)
        or (public.is_college_staff(college_id) and doc_id in ('slots', 'staff'))
    )
    with check (
        public.is_college_admin(college_id)
        or (public.is_college_staff(college_id) and doc_id in ('slots', 'staff'))
    );

drop policy if exists "system_data_delete" on public.college_system_data;
create policy "system_data_delete" on public.college_system_data
    for delete to authenticated
    using (public.is_college_admin(college_id));

-- EXAM SESSIONS
drop policy if exists "exam_sessions_select" on public.exam_sessions;
create policy "exam_sessions_select" on public.exam_sessions
    for select to authenticated
    using (public.is_college_member(college_id));

drop policy if exists "exam_sessions_write" on public.exam_sessions;
create policy "exam_sessions_write" on public.exam_sessions
    for all to authenticated
    using (public.is_college_admin(college_id))
    with check (public.is_college_admin(college_id));

-- SESSION STUDENTS
drop policy if exists "session_students_select" on public.session_students;
create policy "session_students_select" on public.session_students
    for select to authenticated
    using (public.is_college_member(college_id));

drop policy if exists "session_students_write" on public.session_students;
create policy "session_students_write" on public.session_students
    for all to authenticated
    using (public.is_college_admin(college_id))
    with check (public.is_college_admin(college_id));

-- SLOTS DAILY (Admins + Faculty Staff can read/update for volunteering/exchanges)
drop policy if exists "slots_daily_all" on public.slots_daily;
create policy "slots_daily_all" on public.slots_daily
    for all to authenticated
    using (public.is_college_member(college_id))
    with check (public.is_college_member(college_id));

-- LEGACY SLOTS DATA & CHUNKS
drop policy if exists "legacy_slots_data_all" on public.legacy_slots_data;
create policy "legacy_slots_data_all" on public.legacy_slots_data
    for all to authenticated
    using (public.is_college_member(college_id))
    with check (public.is_college_member(college_id));

drop policy if exists "legacy_data_chunks_all" on public.legacy_data_chunks;
create policy "legacy_data_chunks_all" on public.legacy_data_chunks
    for all to authenticated
    using (public.is_college_admin(college_id))
    with check (public.is_college_admin(college_id));

-- ACTIVITY LOGS
drop policy if exists "activity_logs_select" on public.activity_logs;
create policy "activity_logs_select" on public.activity_logs
    for select to authenticated
    using (public.is_college_member(college_id));

drop policy if exists "activity_logs_insert" on public.activity_logs;
create policy "activity_logs_insert" on public.activity_logs
    for insert to authenticated
    with check (public.is_college_member(college_id));

drop policy if exists "activity_logs_delete" on public.activity_logs;
create policy "activity_logs_delete" on public.activity_logs
    for delete to authenticated
    using (public.is_college_admin(college_id));

-- LIVE PRESENCE
drop policy if exists "live_presence_select" on public.live_presence;
create policy "live_presence_select" on public.live_presence
    for select to authenticated
    using (public.is_college_member(college_id));

drop policy if exists "live_presence_write" on public.live_presence;
create policy "live_presence_write" on public.live_presence
    for all to authenticated
    using (
        public.is_college_admin(college_id)
        or (public.is_college_member(college_id) and lower(doc_id) = public.auth_email())
    )
    with check (
        public.is_college_admin(college_id)
        or (public.is_college_member(college_id) and lower(doc_id) = public.auth_email())
    );

-- PUBLIC SEATING (Anonymous students query via /api/public-seating; direct client access restricted to college members/admins)
drop policy if exists "public_seating_select" on public.public_seating;
create policy "public_seating_select" on public.public_seating
    for select to authenticated
    using (
        public.is_super_admin()
        or public.is_college_member(coalesce(college_id, data->>'collegeId', doc_id))
    );

drop policy if exists "public_seating_write" on public.public_seating;
create policy "public_seating_write" on public.public_seating
    for all to authenticated
    using (
        public.is_super_admin()
        or public.is_college_admin(coalesce(college_id, data->>'collegeId', doc_id))
    )
    with check (
        public.is_super_admin()
        or public.is_college_admin(coalesce(college_id, data->>'collegeId', doc_id))
    );

-- PUBLIC PRINT QUEUE
drop policy if exists "public_print_queue_all" on public.public_print_queue;
create policy "public_print_queue_all" on public.public_print_queue
    for all to authenticated
    using (public.is_college_admin(coalesce(college_id, doc_id)))
    with check (public.is_college_admin(coalesce(college_id, doc_id)));

-- 4. SUPABASE REALTIME PUBLICATION (Use DEFAULT replica identity to avoid sending duplicate old JSONB blobs)
-- ----------------------------------------------------------------------------
alter table public.colleges replica identity default;
alter table public.college_system_data replica identity default;
alter table public.exam_sessions replica identity default;
alter table public.slots_daily replica identity default;
alter table public.live_presence replica identity default;

do $$
declare
    tbl text;
begin
    foreach tbl in array array[
        'colleges',
        'college_system_data',
        'exam_sessions',
        'slots_daily',
        'live_presence'
    ] loop
        if not exists (
            select 1
            from pg_publication_tables
            where pubname = 'supabase_realtime'
              and schemaname = 'public'
              and tablename = tbl
        ) then
            execute format('alter publication supabase_realtime add table public.%I', tbl);
        end if;
    end loop;
end $$;

-- 5. SUPABASE STORAGE BUCKET & POLICIES
-- ----------------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('examflow-storage', 'examflow-storage', false)
on conflict (id) do nothing;

drop policy if exists "examflow_storage_select" on storage.objects;
create policy "examflow_storage_select" on storage.objects
    for select to authenticated
    using (
        bucket_id = 'examflow-storage'
        and (storage.foldername(name))[1] in ('colleges', 'historical_sessions')
        and public.is_college_member((storage.foldername(name))[2])
    );

drop policy if exists "examflow_storage_insert" on storage.objects;
create policy "examflow_storage_insert" on storage.objects
    for insert to authenticated
    with check (
        bucket_id = 'examflow-storage'
        and (storage.foldername(name))[1] in ('colleges', 'historical_sessions')
        and public.is_college_admin((storage.foldername(name))[2])
    );

drop policy if exists "examflow_storage_update" on storage.objects;
create policy "examflow_storage_update" on storage.objects
    for update to authenticated
    using (
        bucket_id = 'examflow-storage'
        and (storage.foldername(name))[1] in ('colleges', 'historical_sessions')
        and public.is_college_admin((storage.foldername(name))[2])
    )
    with check (
        bucket_id = 'examflow-storage'
        and (storage.foldername(name))[1] in ('colleges', 'historical_sessions')
        and public.is_college_admin((storage.foldername(name))[2])
    );

drop policy if exists "examflow_storage_delete" on storage.objects;
create policy "examflow_storage_delete" on storage.objects
    for delete to authenticated
    using (
        bucket_id = 'examflow-storage'
        and (storage.foldername(name))[1] in ('colleges', 'historical_sessions')
        and public.is_college_admin((storage.foldername(name))[2])
    );

-- ============================================================================
-- OPTIONAL: Seed your initial college admin email below if starting fresh
-- without setting ADMIN_EMAIL in Vercel environment variables:
--
-- insert into public.global_settings (doc_id, data)
-- values ('whitelist', '{"emails": ["your-admin@gmail.com"]}'::jsonb)
-- on conflict (doc_id) do update set data = excluded.data;
-- ============================================================================
