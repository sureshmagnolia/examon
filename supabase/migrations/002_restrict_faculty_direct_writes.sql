-- ============================================================================
-- Migration 002 — Restrict faculty to the atomic RPCs
-- ----------------------------------------------------------------------------
-- Run ONLY AFTER the app version that uses invig_apply_slot_ops /
-- invig_apply_advance_unav_ops is deployed (v12.9.0+), and faculty have
-- reloaded the page. Before that, older open tabs would still write directly.
--
-- After this migration:
--   * Faculty can READ slots and system data, but can only CHANGE them via the
--     RPCs, which only let them change their own entries (volunteer, cancel,
--     exchange, unavailability) and enforce lock / capacity rules.
--   * Only college admins can write slots_daily, legacy_slots_data and any
--     system_data document (including the staff directory).
-- Re-runnable.
-- ============================================================================

drop policy if exists "slots_daily_all" on public.slots_daily;
drop policy if exists "slots_daily_select" on public.slots_daily;
drop policy if exists "slots_daily_write" on public.slots_daily;
create policy "slots_daily_select" on public.slots_daily
    for select to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));
create policy "slots_daily_write" on public.slots_daily
    for all to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "legacy_slots_data_all" on public.legacy_slots_data;
drop policy if exists "legacy_slots_data_select" on public.legacy_slots_data;
drop policy if exists "legacy_slots_data_write" on public.legacy_slots_data;
create policy "legacy_slots_data_select" on public.legacy_slots_data
    for select to authenticated
    using (college_id = any (coalesce((select public.my_college_ids()), array[]::text[])));
create policy "legacy_slots_data_write" on public.legacy_slots_data
    for all to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "system_data_insert" on public.college_system_data;
create policy "system_data_insert" on public.college_system_data
    for insert to authenticated
    with check (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));

drop policy if exists "system_data_update" on public.college_system_data;
create policy "system_data_update" on public.college_system_data
    for update to authenticated
    using (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])))
    with check (college_id = any (coalesce((select public.my_admin_college_ids()), array[]::text[])));
