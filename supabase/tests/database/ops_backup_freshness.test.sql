-- ops_backup_freshness.test.sql — environments plan C9 (FT-02, decision D6; migration 000214).
--   1. ops.backup_freshness(text) is a pinned SECURITY DEFINER function that no API role may execute;
--   2. it answers the newest run of the asked environment only (status, times, age from the start), and nothing when
--      that environment has no run;
--   3. a read-only login role shaped like clinicos_drift_ro (production bootstrap SQL block 4: USAGE on ops + EXECUTE
--      on this function, nothing else) reads the freshness through the function but cannot read ops.backup_runs itself.
-- Synthetic rows only; the file rolls back.
begin;
select plan(13);

select has_function('ops', 'backup_freshness', array['text'], 'ops.backup_freshness(text) exists');
select is((select prosecdef from pg_proc where oid = 'ops.backup_freshness(text)'::regprocedure), true,
  'it is SECURITY DEFINER (ops.backup_runs has RLS on and no policy)');
select is((select proconfig from pg_proc where oid = 'ops.backup_freshness(text)'::regprocedure), array['search_path=""'],
  'its search_path is pinned to empty');
select is(has_function_privilege('anon', 'ops.backup_freshness(text)', 'execute'), false, 'anon cannot execute it');
select is(has_function_privilege('authenticated', 'ops.backup_freshness(text)', 'execute'), false, 'authenticated cannot execute it');
select is(has_function_privilege('service_role', 'ops.backup_freshness(text)', 'execute'), false, 'service_role cannot execute it');

delete from ops.backup_runs;
select is((select count(*)::int from ops.backup_freshness('production')), 0, 'no run recorded: no row');

insert into ops.backup_runs (environment, started_at, finished_at, status, object_key, archive_bytes, duration_s, archive_sha256, error_code)
values
  ('production', now() - interval '13 hours', now() - interval '13 hours' + interval '4 minutes', 'ok',
   'production/2026-01-01T020000Z.tar.age', 1000, 240, repeat('a', 64), null),
  ('production', now() - interval '30 minutes', now() - interval '26 minutes', 'failed', null, null, 240, null, 'dump_failed'),
  ('staging', now() - interval '5 minutes', now() - interval '1 minute', 'ok',
   'staging/2026-01-01T140000Z.tar.age', 1000, 240, repeat('b', 64), null);

select is((select status from ops.backup_freshness('production')), 'failed',
  'the newest production run is answered, even when it failed (the gate refuses it)');
select ok((select age_seconds between 1790 and 1810 from ops.backup_freshness('production')),
  'age_seconds counts from the start of that run');
select is((select status from ops.backup_freshness('staging')), 'ok', 'another environment''s runs are not mixed in');

insert into ops.backup_runs (environment, started_at, finished_at, status, object_key, archive_bytes, duration_s, archive_sha256)
values ('production', now() - interval '10 minutes', now() - interval '6 minutes', 'ok',
        'production/2026-01-01T140000Z.tar.age', 1000, 240, repeat('c', 64));
select is((select status || ':' || (age_seconds < 700)::text from ops.backup_freshness('production')), 'ok:true',
  'a newer ok run replaces the failed one');

-- The production read-only role, as the bootstrap SQL builds it (a throwaway name; rolled back with the file).
create role c214_drift_ro_probe nologin noinherit nobypassrls;
grant c214_drift_ro_probe to current_user;  -- PG16+: the creator needs membership to SET ROLE
grant usage on schema ops to c214_drift_ro_probe;
grant execute on function ops.backup_freshness(text) to c214_drift_ro_probe;
-- Runs one statement as the probe role and returns its text answer or the SQLSTATE (pgTAP itself stays with postgres).
create function pg_temp.as_probe(p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  set local role c214_drift_ro_probe;
  begin
    execute p_sql into v_out;
  exception when others then
    v_out := 'error:' || sqlstate;
  end;
  reset role;
  return v_out;
end;
$f$;
select is(pg_temp.as_probe($$select status from ops.backup_freshness('production')$$), 'ok',
  'the read-only role reads the freshness through the function');
select is(pg_temp.as_probe($$select count(*)::text from ops.backup_runs$$), 'error:42501',
  'the read-only role cannot read ops.backup_runs itself (no object key, digest or counts)');

select * from finish();
rollback;
