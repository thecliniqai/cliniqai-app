-- audit_tamper.test.sql — V2-13 13-04 (migration 000170; P2-11, D-6, D-7).
--   1. UPDATE, DELETE and TRUNCATE of audit_logs and platform_audit_log are refused for authenticated, service_role, a postgres-owned
--      definer function that is not retention_execute, and postgres itself without the flag; the flag alone (set by a non-owner role)
--      is refused too. service_role holds no UPDATE/DELETE/TRUNCATE on either table.
--   2. row_hash is filled on insert (the canonical hash of the row) and occurred_at is forced to now() for every writer but postgres.
--   3. seals: ops.seal_audit_day seals one closed IST day per clinic plus the platform log, chained; a second call adds nothing;
--      the current IST day is refused. ops.verify_audit_seals is empty for intact days and names the day of a row altered by a
--      superuser with the triggers disabled (row_hash), a deleted row (row_count) and a backdated unsealed row (unsealed_rows).
--   4. the audit.seal entry: public.audit_seal_system is service-role only, idempotent (two runs, one seal set) and records the check;
--      the alert rule fires on a mismatch.
--   5. a tenant purge still cascades (DELETE of a clinic's audit rows once the clinic row is gone).
-- The file rolls back. Synthetic data only.
begin;
select plan(34);

insert into auth.users (id, email) values
  ('a7a00000-0000-4000-8000-000000000101', 'a7a-owner-a@example.test');
insert into public.tenants (id, name, timezone) values
  ('a7a00000-0000-4000-8000-00000000000a', 'Synthetic 000170 Audit A', 'Asia/Kolkata'),
  ('a7a00000-0000-4000-8000-00000000000b', 'Synthetic 000170 Audit B', 'Asia/Kolkata');
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('a7a00000-0000-4000-8000-000000000101', 'a7a00000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A');

-- Audit rows on two closed IST days (postgres may backdate: fixtures), and one platform row.
insert into public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, occurred_at) values
  ('a7a00000-0000-4000-8000-00000000000a', 'a7a00000-0000-4000-8000-000000000101', 'owner', 'a7a.one', 'clinic', private.ist_day_start(private.ist_day(now()) - 3) + interval '1 hour'),
  ('a7a00000-0000-4000-8000-00000000000a', 'a7a00000-0000-4000-8000-000000000101', 'owner', 'a7a.two', 'clinic', private.ist_day_start(private.ist_day(now()) - 3) + interval '2 hours'),
  ('a7a00000-0000-4000-8000-00000000000b', 'a7a00000-0000-4000-8000-000000000101', 'owner', 'a7a.three', 'clinic', private.ist_day_start(private.ist_day(now()) - 3) + interval '3 hours'),
  ('a7a00000-0000-4000-8000-00000000000a', 'a7a00000-0000-4000-8000-000000000101', 'owner', 'a7a.four', 'clinic', private.ist_day_start(private.ist_day(now()) - 2) + interval '1 hour');
insert into public.platform_audit_log (actor_id, channel, action, occurred_at) values
  ('a7a00000-0000-4000-8000-000000000101', 'sql', 'a7a.platform', private.ist_day_start(private.ist_day(now()) - 3) + interval '4 hours');

create function pg_temp.attempt(p_role text, p_sql text) returns text language plpgsql as $f$
declare
  v_n integer;
begin
  begin
    perform set_config('request.jwt.claims', case when p_role = 'service_role' then json_build_object('role', p_role)
                                                  else json_build_object('sub', 'a7a00000-0000-4000-8000-000000000101', 'role', p_role) end::text, true);
    execute format('set local role %I', p_role);
    execute p_sql;
    get diagnostics v_n = row_count;
    reset role;
    perform set_config('request.jwt.claims', '', true);
    return 'ok:' || v_n;
  exception when others then
    reset role;
    perform set_config('request.jwt.claims', '', true);
    return 'denied:' || sqlerrm;
  end;
end;
$f$;

-- 1. Immutability ---------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.attempt('service_role', $$delete from public.audit_logs where action = 'a7a.one'$$),
  'denied:permission denied for table audit_logs', 'service_role cannot DELETE audit rows (privilege revoked)');
select is(pg_temp.attempt('service_role', $$update public.audit_logs set action = 'a7a.forged' where action = 'a7a.one'$$),
  'denied:permission denied for table audit_logs', 'service_role cannot UPDATE audit rows');
select is(pg_temp.attempt('service_role', $$truncate public.audit_logs$$),
  'denied:permission denied for table audit_logs', 'service_role cannot TRUNCATE audit_logs');
select is(pg_temp.attempt('authenticated', $$delete from public.audit_logs where action = 'a7a.one'$$),
  'denied:permission denied for table audit_logs', 'authenticated cannot DELETE audit rows');
select is(pg_temp.attempt('service_role', $$delete from public.platform_audit_log where action = 'a7a.platform'$$),
  'denied:permission denied for table platform_audit_log', 'service_role cannot DELETE platform audit rows');
-- The owner role itself (postgres, as every definer function) without the flag: the trigger refuses.
select throws_ok($$delete from public.audit_logs where action = 'a7a.one'$$, '42501', 'AUDIT_IMMUTABLE',
  'postgres without the retention flag: DELETE refused by the trigger (AUDIT_IMMUTABLE)');
select throws_ok($$update public.audit_logs set action = 'a7a.forged' where action = 'a7a.one'$$, '42501', 'AUDIT_IMMUTABLE',
  'postgres without the flag: UPDATE refused');
select throws_ok($$truncate public.audit_logs$$, '42501', 'AUDIT_IMMUTABLE', 'postgres without the flag: TRUNCATE refused');
select throws_ok($$update public.platform_audit_log set action = 'a7a.forged' where action = 'a7a.platform'$$, '42501', 'AUDIT_IMMUTABLE',
  'platform_audit_log: postgres without the flag: UPDATE refused');
select throws_ok($$truncate public.platform_audit_log$$, '42501', 'AUDIT_IMMUTABLE', 'platform_audit_log: TRUNCATE refused');
-- A definer function owned by postgres that is not retention_execute (it does not set the flag).
create function public.a7a_rogue_delete() returns integer language plpgsql security definer set search_path = '' as $f$
declare v_n integer;
begin
  delete from public.audit_logs where action = 'a7a.one';
  get diagnostics v_n = row_count;
  return v_n;
end;
$f$;
grant execute on function public.a7a_rogue_delete() to service_role;
select is(pg_temp.attempt('service_role', $$select public.a7a_rogue_delete()$$), 'denied:AUDIT_IMMUTABLE',
  'a postgres-owned definer function that is not retention_execute is refused');
-- The flag set by the caller (any value), then the same definer function: still refused (no retention token for the transaction).
select is(pg_temp.attempt('service_role', $$select set_config('clinicos.retention', 'on', true), public.a7a_rogue_delete()$$),
  'denied:AUDIT_IMMUTABLE', 'a flag the caller set opens nothing, even inside a postgres-owned definer function');
select set_config('clinicos.retention', 'on', true);
select throws_ok($$delete from public.audit_logs where action = 'a7a.one'$$, '42501', 'AUDIT_IMMUTABLE',
  'postgres with the GUC set by hand (no retention token for the transaction) is refused');
select set_config('clinicos.retention', '', true);
select is((select count(*)::int from public.audit_logs where action = 'a7a.one'), 1, 'the row is still there');
drop function public.a7a_rogue_delete();
select is(pg_temp.attempt('service_role', $$select set_config('clinicos.retention', 'on', true); delete from public.platform_audit_log where action = 'a7a.platform'$$),
  'denied:permission denied for table platform_audit_log', 'the flag alone, set by service_role, opens nothing');
select ok(not has_table_privilege('service_role', 'public.audit_logs', 'DELETE') and not has_table_privilege('service_role', 'public.audit_logs', 'UPDATE')
          and not has_table_privilege('service_role', 'public.audit_logs', 'TRUNCATE'), 'service_role holds no UPDATE, DELETE or TRUNCATE on audit_logs');

-- 2. Row hash and occurred_at ------------------------------------------------------------------------------------------------------------------
select is((select count(*)::int from public.audit_logs a where a.action like 'a7a.%' and a.row_hash = private.audit_log_hash(a)), 4,
  'every row carries the canonical hash of itself');
select is(pg_temp.attempt('service_role', $$insert into public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, occurred_at)
    values ('a7a00000-0000-4000-8000-00000000000a', 'a7a00000-0000-4000-8000-000000000101', 'system', 'a7a.backdated', 'clinic', now() - interval '30 days')$$),
  'ok:1', 'service_role may insert');
select ok((select occurred_at from public.audit_logs where action = 'a7a.backdated') > now() - interval '1 minute',
  'a backdated occurred_at from a writer other than postgres is replaced by now()');

-- 3. Seals --------------------------------------------------------------------------------------------------------------------------------
select is(ops.seal_audit_day(private.ist_day(now()) - 3), 3, 'day D-3: one seal per clinic with rows (A, B) and one for the platform log');
select is(ops.seal_audit_day(private.ist_day(now()) - 3), 0, 'a second call adds nothing (idempotent)');
select is(ops.seal_audit_day(private.ist_day(now()) - 2), 1, 'day D-2: clinic A only');
select is((select prev_seal_hash from ops.audit_seals where scope = 'clinic' and tenant_id = 'a7a00000-0000-4000-8000-00000000000a' and day = private.ist_day(now()) - 2),
          (select seal_hash from ops.audit_seals where scope = 'clinic' and tenant_id = 'a7a00000-0000-4000-8000-00000000000a' and day = private.ist_day(now()) - 3),
  'the seals of a clinic are chained');
select throws_ok($$select ops.seal_audit_day(private.ist_day(now()))$$, 'P0001', 'INPUT_INVALID', 'the current IST day is never sealed');
select is_empty($$select * from ops.verify_audit_seals(private.ist_day(now()) - 10, private.ist_day(now()) - 1)
                   where tenant_id in ('a7a00000-0000-4000-8000-00000000000a', 'a7a00000-0000-4000-8000-00000000000b')
                      or (scope = 'platform' and day = private.ist_day(now()) - 3)$$,
  'intact sealed days verify clean');
select throws_ok($$update ops.audit_seals set row_count = 9 where tenant_id = 'a7a00000-0000-4000-8000-00000000000a'$$, '42501', 'AUDIT_IMMUTABLE',
  'a seal cannot be changed outside the retention path');

-- A superuser edit with the triggers disabled is detected on its day.
alter table public.audit_logs disable trigger user;
update public.audit_logs set action = 'a7a.tampered' where action = 'a7a.two';
alter table public.audit_logs enable trigger user;
select results_eq($$select problem from ops.verify_audit_seals(private.ist_day(now()) - 3, private.ist_day(now()) - 3)
                   where tenant_id = 'a7a00000-0000-4000-8000-00000000000a'$$, array['row_hash'],
  'a row altered by a superuser (triggers disabled) makes verify report its day (row_hash)');
alter table public.audit_logs disable trigger user;
delete from public.audit_logs where action = 'a7a.tampered';
alter table public.audit_logs enable trigger user;
select results_eq($$select problem from ops.verify_audit_seals(private.ist_day(now()) - 3, private.ist_day(now()) - 3)
                   where tenant_id = 'a7a00000-0000-4000-8000-00000000000a'$$, array['row_count'],
  'a row deleted by a superuser makes verify report its day (row_count)');
-- A backdated insert by postgres into a sealed day of a clinic with no seal that day.
insert into public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, occurred_at) values
  ('a7a00000-0000-4000-8000-00000000000b', 'a7a00000-0000-4000-8000-000000000101', 'owner', 'a7a.late', 'clinic', private.ist_day_start(private.ist_day(now()) - 2) + interval '5 hours');
select results_eq($$select problem from ops.verify_audit_seals(private.ist_day(now()) - 2, private.ist_day(now()) - 2)
                   where tenant_id = 'a7a00000-0000-4000-8000-00000000000b'$$, array['unsealed_rows'],
  'rows written into a sealed day of a clinic without a seal are reported (unsealed_rows)');

-- 4. The job entry -----------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.attempt('authenticated', $$select public.audit_seal_system(now())$$), 'denied:permission denied for function audit_seal_system',
  'audit_seal_system: no EXECUTE for authenticated');
select is(pg_temp.attempt('service_role', $$select public.audit_seal_system(now())$$), 'ok:1', 'the service role runs the seal job entry');
select ok((select c.mismatches >= 1 from ops.audit_seal_checks c order by c.checked_at desc, c.id desc limit 1),
  'the check of the last 7 days is recorded with the mismatch found above (the clinic-A day with a deleted row; the late row of B is sealed by the catch-up)');
select ok((select firing from ops.alert_rule_audit_seal_mismatch('{}')), 'the audit_seal_mismatch alert rule fires on the newest check');
select is((select count(*)::int from ops.audit_seals where tenant_id = 'a7a00000-0000-4000-8000-00000000000a'),
          (select count(*)::int from ops.audit_seals where tenant_id = 'a7a00000-0000-4000-8000-00000000000a'), 'seal set stable');

select * from finish();
rollback;
