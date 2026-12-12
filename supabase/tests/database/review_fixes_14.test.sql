-- review_fixes_14.test.sql — V2-14 close, PR-2 fix round of the adversarial review (migration 000204_review_fixes_14.sql).
--
-- A. ADV-01: a receptionist, a doctor and an owner (patients:edit) cannot change any lifecycle / system column of
--    public.patients through the API role (column grant; the lifecycle guard trigger behind it), and can still edit a profile
--    field; the owner path (definer commands, retention executors) still writes the markers.
-- B. ADV-02: an owner and an admin (clinic:manage) cannot change tenants.purged_at / id / created_at; a profile field still
--    saves; the purge executor path (owner) still sets purged_at.
-- C. ADV-04: no private.* function is executable by anon or PUBLIC.
-- D. ADV-03: CSP violation reports have their own daily cap and overflow counter; a CSP flood leaves the real-error budget
--    untouched, and the real-error cap still holds.
-- E. 000203 DST edge: 45-minute slots across the 2031-03-09 America/New_York spring-forward gap never overlap.
-- Synthetic data only; the file rolls back.
begin;
select plan(71);

-- Fixtures -----------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('c2040000-0000-4000-8000-000000000101', 'c204-owner-a@example.test'),
  ('c2040000-0000-4000-8000-000000000102', 'c2040-doctor-a@example.test'),
  ('c2040000-0000-4000-8000-000000000103', 'c204-admin-a@example.test'),
  ('c2040000-0000-4000-8000-000000000105', 'c204-receptionist-a@example.test'),
  ('c2040000-0000-4000-8000-000000000201', 'c204-owner-b@example.test'),
  ('c2040000-0000-4000-8000-000000000301', 'c204-owner-ny@example.test');
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select u.id, u.id, now(), now(), 'aal1' from auth.users u where u.id::text like 'c2040000-%';
insert into public.tenants (id, name, timezone) values
  ('c2040000-0000-4000-8000-00000000000a', 'Synthetic 000204 Clinic A', 'Asia/Kolkata'),
  ('c2040000-0000-4000-8000-00000000000b', 'Synthetic 000204 Clinic B', 'Asia/Kolkata'),
  ('c2040000-0000-4000-8000-00000000000d', 'Synthetic 000204 Clinic (New York)', 'America/New_York');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c2040000-0000-4000-8000-00000000000a', 'c2040000-0000-4000-8000-00000000000b');
insert into public.memberships (user_id, tenant_id, role) values
  ('c2040000-0000-4000-8000-000000000101', 'c2040000-0000-4000-8000-00000000000a', 'owner'),
  ('c2040000-0000-4000-8000-000000000102', 'c2040000-0000-4000-8000-00000000000a', 'doctor'),
  ('c2040000-0000-4000-8000-000000000103', 'c2040000-0000-4000-8000-00000000000a', 'admin'),
  ('c2040000-0000-4000-8000-000000000105', 'c2040000-0000-4000-8000-00000000000a', 'receptionist'),
  ('c2040000-0000-4000-8000-000000000201', 'c2040000-0000-4000-8000-00000000000b', 'owner');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c2040000-0000-4000-8000-000000001001', 'c2040000-0000-4000-8000-00000000000a', 'Synthetic Lifecycle Patient', '+919000020401',
   'c2040000-0000-4000-8000-000000000101');

-- One statement under a real principal (live session): 'ok:<result>' or 'error:<sqlstate>:<message>'.
create function pg_temp.act(p_user uuid, p_tenant uuid, p_sql text) returns text language plpgsql as $f$
declare
  v_res text;
begin
  begin
    perform set_config('request.jwt.claims',
      json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', p_user)::text, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', p_tenant)::text, true);
    set local role authenticated;
    execute p_sql into v_res;
    reset role;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.headers', '', true);
    return 'ok:' || coalesce(v_res, '');
  exception when others then
    reset role;
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.headers', '', true);
    return 'error:' || sqlstate || ':' || sqlerrm;
  end;
end
$f$;

-- act() inside a subtransaction that is always undone: a matrix cell's outcome never changes the row for the next cell.
create function pg_temp.try(p_user uuid, p_tenant uuid, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    v_out := pg_temp.act(p_user, p_tenant, p_sql);
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    null;
  end;
  return v_out;
end
$f$;

-- A. ADV-01 patients ---------------------------------------------------------------------------------------------------------
create temp table cells_p (col text, val text) on commit drop;
insert into cells_p values
  ('anonymised_at', 'now()'), ('files_purged_at', 'now()'), ('erased_at', 'now()'), ('erasure_reason', '''Synthetic reason'''),
  ('status', '''erased'''), ('is_deleted', 'true'), ('tenant_id', '''c2040000-0000-4000-8000-00000000000b'''),
  ('id', 'gen_random_uuid()'), ('created_at', 'now()'), ('created_by', '''c2040000-0000-4000-8000-000000000102'''),
  ('objected_at', 'now()'), ('objection_recorded_by', '''c2040000-0000-4000-8000-000000000101''');
create temp table principals_p (label text, uid uuid) on commit drop;
insert into principals_p values
  ('receptionist', 'c2040000-0000-4000-8000-000000000105'), ('doctor', 'c2040000-0000-4000-8000-000000000102'),
  ('owner', 'c2040000-0000-4000-8000-000000000101');

select matches(
  pg_temp.try(pr.uid, 'c2040000-0000-4000-8000-00000000000a',
    format('update public.patients set %I = %s where id = %L returning ''updated''', c.col, c.val, 'c2040000-0000-4000-8000-000000001001')),
  '^error:42501:', format('ADV-01: a %s cannot set patients.%s through the API', pr.label, c.col))
  from principals_p pr cross join cells_p c order by pr.label, c.col;

select is(pg_temp.act(pr.uid, 'c2040000-0000-4000-8000-00000000000a',
    format('update public.patients set full_name = %L where id = %L returning ''updated''', 'Synthetic Renamed ' || pr.label,
           'c2040000-0000-4000-8000-000000001001')),
  'ok:updated', format('ADV-01: a %s can still edit a profile field (full_name)', pr.label))
  from principals_p pr order by pr.label;

select is(pg_temp.act('c2040000-0000-4000-8000-000000000102', 'c2040000-0000-4000-8000-00000000000a',
    $$update public.patients set ai_processing_objected = true where id = 'c2040000-0000-4000-8000-000000001001'
      returning (objected_at is not null and objection_recorded_by = 'c2040000-0000-4000-8000-000000000102')::text$$),
  'ok:true', 'ADV-01: the AI objection still saves, and the database stamps who and when');

select is((select row(p.tenant_id, p.is_deleted, p.status, p.erased_at, p.erasure_reason, p.anonymised_at, p.files_purged_at,
                      p.created_by)::text
             from public.patients p where p.id = 'c2040000-0000-4000-8000-000000001001'),
  row('c2040000-0000-4000-8000-00000000000a'::uuid, false, 'active', null::timestamptz, null::text, null::timestamptz,
      null::timestamptz, 'c2040000-0000-4000-8000-000000000101'::uuid)::text,
  'ADV-01: after every attempt the patient''s lifecycle markers are untouched');

select is((select array_agg(c.col order by c.col) from cells_p c
            where has_column_privilege('authenticated', 'public.patients', c.col, 'UPDATE')),
  null, 'ADV-01: authenticated holds UPDATE on none of the lifecycle / system columns of patients');

-- The trigger behind the grant: with the column grant reopened (in this transaction only), the guard still refuses.
grant update (anonymised_at) on public.patients to authenticated;
select is(pg_temp.act('c2040000-0000-4000-8000-000000000105', 'c2040000-0000-4000-8000-00000000000a',
    $$update public.patients set anonymised_at = now() where id = 'c2040000-0000-4000-8000-000000001001' returning 'updated'$$),
  'error:42501:LIFECYCLE_COLUMN_READONLY', 'ADV-01: the lifecycle guard refuses the change even if a column grant is ever reopened');
revoke update (anonymised_at) on public.patients from authenticated;

update public.patients set files_purged_at = now() where id = 'c2040000-0000-4000-8000-000000001001';
select isnt((select p.files_purged_at from public.patients p where p.id = 'c2040000-0000-4000-8000-000000001001'), null,
  'ADV-01: the owner path (definer commands, retention executors) still writes the markers');

-- B. ADV-02 tenants ----------------------------------------------------------------------------------------------------------
create temp table cells_t (col text, val text) on commit drop;
insert into cells_t values ('purged_at', 'now()'), ('id', 'gen_random_uuid()'), ('created_at', 'now()');
create temp table principals_t (label text, uid uuid) on commit drop;
insert into principals_t values ('owner', 'c2040000-0000-4000-8000-000000000101'), ('admin', 'c2040000-0000-4000-8000-000000000103');

select matches(
  pg_temp.try(pr.uid, 'c2040000-0000-4000-8000-00000000000a',
    format('update public.tenants set %I = %s where id = %L returning ''updated''', c.col, c.val, 'c2040000-0000-4000-8000-00000000000a')),
  '^error:42501:', format('ADV-02: an %s (clinic:manage) cannot set tenants.%s through the API', pr.label, c.col))
  from principals_t pr cross join cells_t c order by pr.label, c.col;

select is(pg_temp.act(pr.uid, 'c2040000-0000-4000-8000-00000000000a',
    format('update public.tenants set name = %L where id = %L returning ''updated''', 'Synthetic 000204 Clinic A ' || pr.label,
           'c2040000-0000-4000-8000-00000000000a')),
  'ok:updated', format('ADV-02: an %s can still save the clinic profile (name)', pr.label))
  from principals_t pr order by pr.label;

select matches(pg_temp.act('c2040000-0000-4000-8000-000000000105', 'c2040000-0000-4000-8000-00000000000a',
    $$update public.tenants set purged_at = now() where id = 'c2040000-0000-4000-8000-00000000000a' returning 'updated'$$),
  '^error:42501:', 'ADV-02: a receptionist cannot set purged_at either');

select is((select array_agg(c.col order by c.col) from cells_t c
            where has_column_privilege('authenticated', 'public.tenants', c.col, 'UPDATE')),
  null, 'ADV-02: authenticated holds UPDATE on none of purged_at / id / created_at');

select is((select t.purged_at from public.tenants t where t.id = 'c2040000-0000-4000-8000-00000000000a'), null,
  'ADV-02: after every attempt the clinic is still in the purge pipeline (purged_at null)');

grant update (purged_at) on public.tenants to authenticated;
select is(pg_temp.act('c2040000-0000-4000-8000-000000000101', 'c2040000-0000-4000-8000-00000000000a',
    $$update public.tenants set purged_at = now() where id = 'c2040000-0000-4000-8000-00000000000a' returning 'updated'$$),
  'error:42501:LIFECYCLE_COLUMN_READONLY', 'ADV-02: the lifecycle guard refuses purged_at even if a column grant is ever reopened');
revoke update (purged_at) on public.tenants from authenticated;

update public.tenants set purged_at = now() where id = 'c2040000-0000-4000-8000-00000000000b';
select isnt((select t.purged_at from public.tenants t where t.id = 'c2040000-0000-4000-8000-00000000000b'), null,
  'ADV-02: the purge executor path (owner) still sets purged_at');

-- C. ADV-04 private.* EXECUTE ------------------------------------------------------------------------------------------------
select is((select array_agg(p.oid::regprocedure::text order by 1) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'private' and has_function_privilege('anon', p.oid, 'EXECUTE')),
  null, 'ADV-04: no private.* function is executable by anon');
select is((select array_agg(p.oid::regprocedure::text order by 1) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'private'
              and (p.proacl is null or exists (select 1 from aclexplode(p.proacl) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'))),
  null, 'ADV-04: no private.* function is executable by PUBLIC');
select ok(has_function_privilege('authenticated', 'private.restricted_lookup(uuid,uuid,uuid)', 'EXECUTE'),
  'ADV-04: authenticated keeps restricted_lookup (RLS helpers)');

-- D. ADV-03 CSP cap ----------------------------------------------------------------------------------------------------------
delete from vault.secrets where name = 'ops_error_ingest_key_sha256';
select vault.create_secret(encode(extensions.digest('pgtap-000204-synthetic-ingest-key-0123456789', 'sha256'), 'hex'),
                           'ops_error_ingest_key_sha256');
delete from ops.error_events where occurred_on = (now() at time zone 'UTC')::date;
delete from ops.error_event_overflow where day = (now() at time zone 'UTC')::date;

create function pg_temp.ingest(p_name text, p_code text, p_message text) returns void language sql as $f$
  select public.ops_ingest_error('pgtap-000204-synthetic-ingest-key-0123456789',
    jsonb_build_object('environment', 'test', 'route_path', '/api/csp-report', 'route_type', 'route', 'error_name', p_name,
                       'error_code', p_code, 'message', p_message));
$f$;

-- A flood: 130 distinct CSP reports in one day.
select pg_temp.ingest('csp.script-src', 'CSP_VIOLATION', 'blocked synthetic ' || i) from generate_series(1, 130) i;
select is((select count(*)::integer from ops.error_events e where e.occurred_on = (now() at time zone 'UTC')::date
            and e.error_code = 'CSP_VIOLATION'), 100, 'ADV-03: CSP reports stop at their own cap (100 new fingerprints a day)');
select is((select o.csp_dropped || '/' || o.dropped from ops.error_event_overflow o where o.day = (now() at time zone 'UTC')::date),
  '30/0', 'ADV-03: the 30 over the cap count as csp_dropped, not as dropped real errors');
select pg_temp.ingest('SyntheticServerError', 'DIAG_SYNTHETIC', 'real error after the flood');
select is((select count(*)::integer from ops.error_events e where e.message = 'real error after the flood'), 1,
  'ADV-03: a real error after a CSP flood is stored');
-- Real errors still have their cap: fill the day to 500 non-CSP fingerprints, the next one overflows.
insert into ops.error_events (fingerprint, occurred_on, environment, error_name, error_code, message)
select encode(extensions.digest('c204-filler-' || i, 'sha256'), 'hex'), (now() at time zone 'UTC')::date, 'test',
       'SyntheticFiller', 'DIAG_SYNTHETIC', 'filler ' || i
  from generate_series(1, 499) i;
select pg_temp.ingest('SyntheticServerError', 'DIAG_SYNTHETIC', 'real error over the cap');
select is((select count(*)::integer from ops.error_events e where e.message = 'real error over the cap'), 0,
  'ADV-03: the real-error cap (500) still holds');
select is((select o.csp_dropped || '/' || o.dropped from ops.error_event_overflow o where o.day = (now() at time zone 'UTC')::date),
  '30/1', 'ADV-03: the dropped real error counts in dropped');
select is((select f.firing from ops.alert_rule_error_sink_overflow('{}'::jsonb) f), true,
  'ADV-03: the overflow alert fires on a real-error drop');

-- E. DST: 45-minute slots across the spring-forward gap ----------------------------------------------------------------------
insert into public.memberships (user_id, tenant_id, role, full_name, availability_schedule, default_slot_duration_minutes) values
  ('c2040000-0000-4000-8000-000000000301', 'c2040000-0000-4000-8000-00000000000d', 'owner', 'Synthetic Owner NY', '{
     "monday": {"enabled": false, "shifts": []}, "tuesday": {"enabled": false, "shifts": []}, "wednesday": {"enabled": false, "shifts": []},
     "thursday": {"enabled": false, "shifts": []}, "friday": {"enabled": false, "shifts": []}, "saturday": {"enabled": false, "shifts": []},
     "sunday": {"enabled": true, "shifts": [{"start": "01:00", "end": "04:00"}]}}'::jsonb, 45);

-- [[local minute, length], ...] (America/New_York) or 'error:<sqlstate>'.
create function pg_temp.core(p_fn text, p_day date) returns text language plpgsql as $f$
declare v_out text;
begin
  execute format($q$
    select coalesce(jsonb_agg(jsonb_build_array(
             (extract(hour from (s.slot_start at time zone 'America/New_York')) * 60
              + extract(minute from (s.slot_start at time zone 'America/New_York')))::integer,
             round(extract(epoch from (s.slot_end - s.slot_start)) / 60)::integer) order by s.slot_start), '[]'::jsonb)::text
      from private.%I('c2040000-0000-4000-8000-00000000000d', 'c2040000-0000-4000-8000-000000000301', %L) s $q$, p_fn, p_day)
    into v_out;
  return v_out;
exception when others then
  return 'error:' || sqlstate;
end;
$f$;

-- Overlapping pairs of the day's slots (count).
create function pg_temp.overlaps(p_fn text, p_day date) returns integer language plpgsql as $f$
declare v_out integer;
begin
  execute format($q$
    with s as (select x.slot_start, x.slot_end from private.%I('c2040000-0000-4000-8000-00000000000d',
                 'c2040000-0000-4000-8000-000000000301', %L) x)
    select count(*)::integer from s a join s b on a.slot_start < b.slot_start and b.slot_start < a.slot_end $q$, p_fn, p_day)
    into v_out;
  return v_out;
end;
$f$;

-- 01:00 EST (45 min) and 03:15 EDT (45 min); the 01:45 slot would end at 03:30 EDT, inside the 03:15 slot, so it is not listed.
select is(pg_temp.core('available_slots_core', date '2031-03-09'), '[[60, 45], [195, 45]]',
  'DST 45: available_slots_core lists 01:00 and 03:15 on the spring-forward Sunday (no straddling slot)');
select is(pg_temp.core('slot_board_core', date '2031-03-09'), '[[60, 45], [195, 45]]',
  'DST 45: slot_board_core lists the same slots');
select is(pg_temp.overlaps('available_slots_core', date '2031-03-09'), 0, 'DST 45: no two free slots overlap');
select is(pg_temp.overlaps('slot_board_core', date '2031-03-09'), 0, 'DST 45: no two board slots overlap');
select is(pg_temp.core('available_slots_core', date '2031-03-16'), '[[60, 45], [105, 45], [150, 45], [195, 45]]',
  'DST 45: an ordinary Sunday is four 45-minute slots from 01:00');

select * from finish();
rollback;
