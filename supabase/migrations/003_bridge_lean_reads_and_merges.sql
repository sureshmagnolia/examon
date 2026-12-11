-- ============================================================================
-- 003: Lean reads and server-side merges for the ExamFlow data bridge (v12.10)
-- ----------------------------------------------------------------------------
-- Run AFTER schema.sql, 001 and 002. Safe to run more than once.
--
-- 1. bridge_get_doc(): a read that skips the download when the copy the browser
--    already holds is still current. The browser sends the fingerprint (md5) of
--    its cached copy; if the row has not changed only {"unchanged": true} comes
--    back. Settings, staff, session headers and the per-tab refreshes therefore
--    cost a few hundred bytes instead of the whole record.
-- 2. bridge_merge_doc(): setDoc(..., {merge:true}) and updateDoc() run on the
--    server. Before this, every merge save first DOWNLOADED the whole record,
--    merged it in the browser and uploaded it again (and two admins saving at
--    the same moment could overwrite each other). Now only the changed fields
--    are sent and the merge happens under a row lock.
--
-- Both functions are SECURITY INVOKER: row-level security applies exactly as
-- it does for direct table access, so they grant no new access. Only the
-- whitelisted document tables below can be named.
-- ============================================================================

create or replace function public.bridge_table_spec(p_table text, out pk text, out scoped boolean)
language sql
immutable
as $$
    select s.pk, s.scoped
    from (values
        ('colleges', 'id', false),
        ('global_settings', 'doc_id', false),
        ('college_system_data', 'doc_id', true),
        ('exam_sessions', 'session_id', true),
        ('session_students', 'doc_id', true),
        ('slots_daily', 'shard_id', true),
        ('legacy_slots_data', 'shard_id', true),
        ('legacy_data_chunks', 'doc_id', true),
        ('public_seating', 'doc_id', false),
        ('public_print_queue', 'doc_id', false)
    ) as s(tbl, pk, scoped)
    where s.tbl = p_table
$$;

-- ---------------------------------------------------------------------------
-- Merge engine (pure). Ops, compiled by the browser from a Firestore-style
-- patch (see compileMergeOps in supabase-bridge-core.js):
--   {"o":"set","p":[path],"v":value}      set a value
--   {"o":"unset","p":[path]}              remove a field
--   {"o":"obj","p":[path]}                make sure the field is an object
--   {"o":"union","p":[path],"v":[..],"ci":bool}   arrayUnion
--   {"o":"remove","p":[path],"v":[..],"ci":bool}  arrayRemove
-- Missing or non-object parents along a path become {} (Firestore behaviour).
-- ci = compare strings case-insensitively (email lists).
-- ---------------------------------------------------------------------------
create or replace function public.bridge_same_item(a jsonb, b jsonb, ci boolean)
returns boolean
language sql
immutable
as $$
    select case
        when ci and jsonb_typeof(a) = 'string' and jsonb_typeof(b) = 'string'
            then lower(btrim(a #>> '{}')) = lower(btrim(b #>> '{}'))
        else a = b
    end
$$;

create or replace function public.bridge_apply_leaf(p_cur jsonb, p_op text, p_val jsonb, p_ci boolean)
returns jsonb
language plpgsql
immutable
as $$
declare
    v_arr jsonb;
    v_item jsonb;
begin
    if p_op = 'set' then
        return p_val;
    elsif p_op = 'obj' then
        if jsonb_typeof(p_cur) = 'object' then return p_cur; end if;
        return '{}'::jsonb;
    elsif p_op = 'union' then
        v_arr := case when jsonb_typeof(p_cur) = 'array' then p_cur else '[]'::jsonb end;
        for v_item in select value from jsonb_array_elements(coalesce(p_val, '[]'::jsonb)) loop
            if not exists (
                select 1 from jsonb_array_elements(v_arr) e(x)
                where public.bridge_same_item(e.x, v_item, p_ci)
            ) then
                v_arr := v_arr || jsonb_build_array(v_item);
            end if;
        end loop;
        return v_arr;
    elsif p_op = 'remove' then
        v_arr := case when jsonb_typeof(p_cur) = 'array' then p_cur else '[]'::jsonb end;
        return coalesce((
            select jsonb_agg(e.x order by e.n)
            from jsonb_array_elements(v_arr) with ordinality e(x, n)
            where not exists (
                select 1 from jsonb_array_elements(coalesce(p_val, '[]'::jsonb)) r(y)
                where public.bridge_same_item(e.x, r.y, p_ci)
            )
        ), '[]'::jsonb);
    end if;
    raise exception 'bridge: unknown merge op %', p_op using errcode = '22023';
end;
$$;

create or replace function public.bridge_apply_at_path(p_doc jsonb, p_path text[], p_op text, p_val jsonb, p_ci boolean)
returns jsonb
language plpgsql
immutable
as $$
declare
    v_doc jsonb := case when jsonb_typeof(p_doc) = 'object' then p_doc else '{}'::jsonb end;
    v_key text;
begin
    if p_path is null or coalesce(array_length(p_path, 1), 0) = 0 then
        raise exception 'bridge: empty merge path' using errcode = '22023';
    end if;
    v_key := p_path[1];
    if array_length(p_path, 1) = 1 then
        if p_op = 'unset' then
            return v_doc - v_key;
        end if;
        return v_doc || jsonb_build_object(v_key, public.bridge_apply_leaf(v_doc -> v_key, p_op, p_val, p_ci));
    end if;
    return v_doc || jsonb_build_object(
        v_key,
        public.bridge_apply_at_path(v_doc -> v_key, p_path[2:], p_op, p_val, p_ci)
    );
end;
$$;

create or replace function public.bridge_apply_merge_ops(p_doc jsonb, p_ops jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
    v_doc jsonb := case when jsonb_typeof(p_doc) = 'object' then p_doc else '{}'::jsonb end;
    v_op jsonb;
    v_path text[];
begin
    if jsonb_typeof(p_ops) is distinct from 'array' then
        raise exception 'bridge: ops must be an array' using errcode = '22023';
    end if;
    for v_op in select value from jsonb_array_elements(p_ops) loop
        select coalesce(array_agg(x order by n), '{}') into v_path
        from jsonb_array_elements_text(v_op -> 'p') with ordinality t(x, n);
        v_doc := public.bridge_apply_at_path(
            v_doc, v_path, v_op ->> 'o', v_op -> 'v', coalesce((v_op ->> 'ci')::boolean, false));
    end loop;
    return v_doc;
end;
$$;

-- ---------------------------------------------------------------------------
-- Conditional read
-- ---------------------------------------------------------------------------
create or replace function public.bridge_get_doc(
    p_table text,
    p_college_id text,
    p_doc_id text,
    p_known_hash text default null,
    p_fields text[] default null
)
returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
    v_spec record;
    v_data jsonb;
    v_hash text;
begin
    select * into v_spec from public.bridge_table_spec(p_table);
    if v_spec.pk is null then
        raise exception 'bridge: table % is not readable through bridge_get_doc', p_table using errcode = '42501';
    end if;

    if v_spec.scoped then
        execute format('select data from public.%I where %I = $1 and college_id = $2', p_table, v_spec.pk)
            into v_data using p_doc_id, p_college_id;
    else
        execute format('select data from public.%I where %I = $1', p_table, v_spec.pk)
            into v_data using p_doc_id;
    end if;

    if v_data is null then
        return jsonb_build_object('exists', false);
    end if;

    if p_fields is not null then
        select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into v_data
        from jsonb_each(v_data) where key = any (p_fields);
    end if;

    v_hash := md5(v_data::text);
    if p_known_hash is not null and p_known_hash = v_hash then
        return jsonb_build_object('exists', true, 'hash', v_hash, 'unchanged', true);
    end if;
    return jsonb_build_object('exists', true, 'hash', v_hash, 'data', v_data);
end;
$$;

-- ---------------------------------------------------------------------------
-- Server-side merge write
-- ---------------------------------------------------------------------------
create or replace function public.bridge_merge_doc(
    p_table text,
    p_college_id text,
    p_doc_id text,
    p_ops jsonb,
    p_must_exist boolean default false
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
    v_spec record;
    v_where text;
    v_old jsonb;
    v_new jsonb;
    v_found boolean;
    v_visible boolean;
    v_cols text := '';
    v_vals text := '';
    v_sets text := '';
    v_rows integer;
    v_attempt integer;
begin
    select * into v_spec from public.bridge_table_spec(p_table);
    if v_spec.pk is null then
        raise exception 'bridge: table % is not writable through bridge_merge_doc', p_table using errcode = '42501';
    end if;
    if p_doc_id is null or p_doc_id = '' then
        raise exception 'bridge: missing document id' using errcode = '22023';
    end if;
    if v_spec.scoped and (p_college_id is null or p_college_id = '') then
        raise exception 'bridge: missing college id' using errcode = '22023';
    end if;

    v_where := format('%I = $1', v_spec.pk) || case when v_spec.scoped then ' and college_id = $2' else '' end;

    for v_attempt in 1..3 loop
        execute format('select data from public.%I where %s for update', p_table, v_where)
            into v_old using p_doc_id, p_college_id;
        get diagnostics v_rows = row_count;
        v_found := v_rows > 0;

        if not v_found then
            -- Readable but not writable for this user: keep the old client behaviour
            -- (an update that matched no writable row was silently ignored).
            execute format('select exists (select 1 from public.%I where %s)', p_table, v_where)
                into v_visible using p_doc_id, p_college_id;
            if v_visible then
                if p_must_exist then
                    return jsonb_build_object('ok', true, 'changed', false, 'denied', true);
                end if;
                raise exception 'new row violates row-level security policy for table "%"', p_table
                    using errcode = '42501';
            end if;
            if p_must_exist then
                raise exception 'Document does not exist: %/%', p_table, p_doc_id using errcode = 'P0002';
            end if;
        end if;

        v_new := public.bridge_apply_merge_ops(coalesce(v_old, '{}'::jsonb), p_ops);

        -- Columns that mirror fields inside the JSON document (see buildRowPayload)
        v_cols := ''; v_vals := ''; v_sets := '';
        if p_table = 'exam_sessions' then
            v_cols := ', exam_timestamp'; v_vals := ', $5'; v_sets := ', exam_timestamp = $5';
        elsif p_table = 'legacy_data_chunks' then
            v_cols := ', chunk_index'; v_vals := ', $6'; v_sets := ', chunk_index = $6';
        elsif p_table in ('public_seating', 'public_print_queue') then
            v_cols := ', college_id'; v_vals := ', $7'; v_sets := ', college_id = $7';
        end if;

        if v_found then
            if v_new = v_old then
                return jsonb_build_object('ok', true, 'changed', false);
            end if;
            execute format('update public.%I set data = $3, updated_at = now()%s where %s', p_table, v_sets, v_where)
                using p_doc_id, p_college_id, v_new, null::jsonb,
                      case when (v_new #>> '{meta,examTimestamp}') ~ '^-?[0-9]+(\.[0-9]+)?$'
                           then (v_new #>> '{meta,examTimestamp}')::numeric::bigint end,
                      case when (v_new ->> 'index') ~ '^-?[0-9]+$' then (v_new ->> 'index')::integer end,
                      coalesce(v_new ->> 'collegeId', p_doc_id);
            get diagnostics v_rows = row_count;
            if v_rows = 0 then
                raise exception 'new row violates row-level security policy for table "%"', p_table
                    using errcode = '42501';
            end if;
            return jsonb_build_object('ok', true, 'changed', true);
        end if;

        execute format(
            'insert into public.%I (%I%s, data, updated_at%s) values ($1%s, $3, now()%s) on conflict do nothing',
            p_table, v_spec.pk,
            case when v_spec.scoped then ', college_id' else '' end,
            v_cols,
            case when v_spec.scoped then ', $2' else '' end,
            v_vals)
            using p_doc_id, p_college_id, v_new, null::jsonb,
                  case when (v_new #>> '{meta,examTimestamp}') ~ '^-?[0-9]+(\.[0-9]+)?$'
                       then (v_new #>> '{meta,examTimestamp}')::numeric::bigint end,
                  case when (v_new ->> 'index') ~ '^-?[0-9]+$' then (v_new ->> 'index')::integer end,
                  coalesce(v_new ->> 'collegeId', p_doc_id);
        get diagnostics v_rows = row_count;
        if v_rows > 0 then
            return jsonb_build_object('ok', true, 'changed', true, 'created', true);
        end if;
        -- Someone created the row between our lookup and insert: merge into theirs.
    end loop;

    raise exception 'bridge: could not merge %/% (row kept changing)', p_table, p_doc_id using errcode = '40001';
end;
$$;

revoke all on function public.bridge_get_doc(text, text, text, text, text[]) from public, anon;
revoke all on function public.bridge_merge_doc(text, text, text, jsonb, boolean) from public, anon;
grant execute on function public.bridge_get_doc(text, text, text, text, text[]) to authenticated;
grant execute on function public.bridge_merge_doc(text, text, text, jsonb, boolean) to authenticated;
grant execute on function public.bridge_apply_merge_ops(jsonb, jsonb) to authenticated;
grant execute on function public.bridge_table_spec(text) to authenticated;
