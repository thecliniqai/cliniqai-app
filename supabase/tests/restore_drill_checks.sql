-- Restore-drill checks (V2-04 04-05a, FT-02, ruling R-11): run against a database just restored from a backup archive
-- by ops/restore-drill/run.sh, and against the primary local stack by tests/ops/restore-drill-checks-db.spec.ts.
-- 04-07c: also proves the runbook's schedule re-creation (ops.ensure_schedules(), migration 000042) on the restore.
-- V2-05 (05-01) replaces this file with its generated pgTAP RLS matrix.
--
-- psql variables (manifest-derived; the drill passes them from manifest-guard.ts's validated copy, the spec computes them
-- live; pass -v ON_ERROR_STOP=1 as well):
--   expected_policies   count of pg_policies in public + storage
--   expected_functions  count of non-extension functions in public, private, ops
--   expected_users      count of auth.users rows
--
-- 04-07e (N-2b): the drill runs this file through ops/bin/psql-restricted.sh, so it holds no psql meta-command (not
-- even set or gset; no backslash at all), and every variable is used quoted (`:'name'`): psql escapes a quoted value
-- as one literal and never re-lexes it, so a value can only fail its ::int cast, never start a meta-command or end the
-- literal early.
--
-- Everything runs inside BEGIN … ROLLBACK: the probe clinic and patient inserted below never persist. finish(true)
-- raises when any test failed, so psql (ON_ERROR_STOP) exits non-zero and the drill fails. Output is TAP with counts
-- and table names only (no row data).
set standard_conforming_strings = on;
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = extensions, public;

select plan(18);

-- 1. RLS is on for every public table (the failing table names are listed in the diagnostics).
select is_empty(
  $$ select c.relname::text
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity
      order by 1 $$,
  'RLS is enabled on every public table'
);

-- 2-4. The restored policy, function and user counts equal the manifest.
select is(
  (select count(*)::int from pg_policies where schemaname in ('public', 'storage')),
  :'expected_policies'::int,
  'policy count (public, storage) equals the manifest'
);
select is(
  (select count(*)::int
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'private', 'ops')
      and not exists (select 1 from pg_depend d
                       where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')),
  :'expected_functions'::int,
  'function count (public, private, ops) equals the manifest'
);
select is((select count(*)::int from auth.users), :'expected_users'::int, 'auth.users count equals the manifest');

-- 5-6. No schedule and no queued outbound HTTP request came back with the data (research pitfall 8, T-04-13): a drill
-- stack must never call the environment the dump came from.
select is(
  case when to_regclass('cron.job') is null then 0
       else (xpath('/row/c/text()', query_to_xml('select count(*) as c from cron.job', false, true, '')))[1]::text::int
  end,
  0,
  'cron.job is empty'
);
select is(
  case when to_regclass('net.http_request_queue') is null then 0
       else (xpath('/row/c/text()', query_to_xml('select count(*) as c from net.http_request_queue', false, true, '')))[1]::text::int
  end,
  0,
  'net.http_request_queue is empty'
);

-- 7-9. The real-restore path re-creates the schedules (04-07c, M-RESTORE; runbook backup-restore.md §8 step 4): on the
-- restored database ops.ensure_schedules() yields exactly the migrations' thirteen pg_cron jobs (reminder-scan since 000162; audit-seal, retention-sweep, storage-delete since V2-13), `jobs-kick` inactive until
-- the pending-jobs review. Rolled back with everything else, so the drill stack still never schedules anything.
select lives_ok('select ops.ensure_schedules()', 'ops.ensure_schedules() runs on the restored database');
select is(
  (select array_agg(jobname::text order by jobname) from cron.job),
  array['audit-seal', 'billing-housekeeping', 'billing-notify', 'billing-reconcile', 'billing-tick', 'cron-history-cleanup',
        'delivery-reap', 'jobs-kick', 'jobs-reap', 'ops-cleanup', 'ops-evaluate-alerts', 'ops-heartbeat', 'ops-quota-snapshot',
        'ops-quota-weekly-summary', 'reminder-scan', 'retention-sweep', 'storage-delete', 'tenant-lifecycle']::text[],
  'the restore re-creates the expected pg_cron schedule set'
);
select is(
  (select array_agg(jobname::text order by jobname) from cron.job where not active),
  array['jobs-kick']::text[],
  'jobs-kick is re-created inactive (pending jobs reviewed first); every other schedule is active'
);

-- 10-13. Tenant isolation probe: a restored member U of clinic A must see none of a second clinic B's rows.
select isnt_empty(
  $$ select 1 from public.memberships m join auth.users u on u.id = m.user_id $$,
  'a restored membership exists to probe tenant isolation'
);
-- The probe ids live in transaction-local settings (rolled back with everything else), not in psql variables, and are
-- set inside a DO block so that no id is printed.
do $$
declare
  r record;
begin
  select m.user_id, m.tenant_id into r
    from public.memberships m join auth.users u on u.id = m.user_id
   order by m.created_at, m.id
   limit 1;
  if found then
    perform set_config('restore_drill.probe_user', r.user_id::text, true),
            set_config('restore_drill.probe_tenant', r.tenant_id::text, true),
            set_config('restore_drill.probe_tenant_b', gen_random_uuid()::text, true);
  end if;
end $$;

insert into public.tenants (id, name)
values (current_setting('restore_drill.probe_tenant_b')::uuid, 'Restore drill probe clinic');
insert into public.patients (tenant_id, full_name, phone, created_by)
values (current_setting('restore_drill.probe_tenant_b')::uuid, 'Restore Drill Probe', '+910000000000',
        current_setting('restore_drill.probe_user')::uuid);

select is(
  (select count(*)::int from public.patients where tenant_id = current_setting('restore_drill.probe_tenant_b')::uuid),
  1,
  'the probe clinic holds one synthetic patient (seen as postgres)'
);

set local role authenticated;
do $$ begin
  perform set_config('request.jwt.claims',
                     json_build_object('sub', current_setting('restore_drill.probe_user'), 'role', 'authenticated')::text,
                     true);
end $$;

select isnt_empty(
  format('select 1 from public.tenants where id = %L', current_setting('restore_drill.probe_tenant')),
  'the probe member sees its own clinic (claims applied)'
);
select is_empty(
  format(
    $$ with tenant_tables as materialized (
         select c.oid::regclass as rel
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
           join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
          where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
            and has_table_privilege(c.oid, 'SELECT'))
       select rel::text
         from tenant_tables
        where (xpath('/row/c/text()',
                     query_to_xml(format('select count(*) as c from %%s where tenant_id = %%L', rel, %L::uuid),
                                  false, true, '')))[1]::text::int > 0
        order by 1 $$,
    current_setting('restore_drill.probe_tenant_b')),
  'no table with a tenant_id shows the probe member a row of another clinic'
);

-- V2-15 15-04: privileges survive the restore. A new Supabase project grants every new public table, sequence and function
-- to anon/authenticated by default privileges; clinicOS migrations removed that, and pg_dump only re-adds grants, so a
-- restore without ops/restore-drill/run.sh's default-privilege reset left ALL on every public object for anon and
-- authenticated (the 15-04 local drill measured it). The expected state is the migrations' own rule, asserted on the
-- migrated database by supabase/tests/database/grants.test.sql (items 1-3): no TRUNCATE/REFERENCES/TRIGGER/MAINTAIN for
-- anon or authenticated, no privilege at all for anon, and no anon/authenticated entry in role postgres's default ACLs
-- for public. Legitimate authenticated SELECT/INSERT/UPDATE/DELETE grants are not judged here (they are restored as
-- dumped; the authorisation matrix tests their effect).
select is_empty(
  $$ select c.relname || ':' || a.grantee::regrole::text || ':' || a.privilege_type
       from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace, pg_catalog.aclexplode(c.relacl) a
      where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
        and a.grantee in ('anon'::regrole, 'authenticated'::regrole)
        and a.privilege_type in ('TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN')
      order by 1 $$,
  'restored: no anon/authenticated TRUNCATE, REFERENCES, TRIGGER or MAINTAIN on any public table'
);
select is_empty(
  $$ select c.relname || ':' || a.privilege_type
       from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace, pg_catalog.aclexplode(c.relacl) a
      where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'S') and a.grantee = 'anon'::regrole
      order by 1 $$,
  'restored: anon holds no table, view or sequence privilege in public'
);
select is_empty(
  $$ select d.defaclobjtype::text || ':' || a.grantee::regrole::text
       from pg_catalog.pg_default_acl d
       join pg_catalog.pg_namespace n on n.oid = d.defaclnamespace, pg_catalog.aclexplode(d.defaclacl) a
      where d.defaclrole = 'postgres'::regrole and n.nspname = 'public'
        and a.grantee in ('anon'::regrole, 'authenticated'::regrole)
      order by 1 $$,
  'restored: role postgres''s default privileges in public grant nothing to anon or authenticated'
);

-- V2-15 review R-9: anon EXECUTE on restored public functions. A partial default-privilege reset (tables done, functions
-- not) would leave every restored public function, SECURITY DEFINER ones included, executable by anon. The allowlist is
-- what the migrations grant to anon on a migrated database (has_function_privilege, so PUBLIC grants count too; extension
-- members excluded): the token, API-key and probe entry points of the definer catalogue
-- (supabase/tests/database/definer_functions.test.sql) plus three pure helpers. The second check makes the list equal to the
-- migrated state, so tests/ops/restore-drill-checks-db.spec.ts (primary stack, every CI run) fails when a migration adds or
-- removes an anon function and this list is not updated.
create temporary table restore_drill_anon_allowlist (sig text primary key) on commit drop;
insert into restore_drill_anon_allowlist (sig) values
    ('public.api_v1_appointments_list(text,date,date,uuid,uuid)'),
    ('public.api_v1_book(text,text,uuid,timestamp with time zone,integer,uuid,jsonb)'),
    ('public.api_v1_cancel(text,text,uuid,bigint,text)'),
    ('public.api_v1_patient_lookup(text,text)'),
    ('public.api_v1_reschedule(text,text,uuid,timestamp with time zone,bigint)'),
    ('public.api_v1_slots(text,uuid,date,date)'),
    ('public.consume_reschedule_token(text,timestamp with time zone)'),
    ('public.get_reschedule_context(text,timestamp with time zone,timestamp with time zone)'),
    ('public.get_reschedule_slots(text,date)'),
    ('public.is_valid_weekly_schedule(jsonb)'),
    ('public.normalize_indian_phone_e164(text)'),
    ('public.ops_ingest_error(text,jsonb)'),
    ('public.peek_invitation(text)'),
    ('public.rate_limit_hit(text,text)'),
    ('public.readiness_probe(text)'),
    ('public.resolve_share_token(text,text[])');
select is_empty(
  $$ select p.oid::regprocedure::text
       from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')
        and not exists (select 1 from pg_catalog.pg_depend d
                         where d.classid = 'pg_catalog.pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
        and ('public.' || p.oid::regprocedure::text) not in (select sig from restore_drill_anon_allowlist)
      order by 1 $$,
  'restored: anon executes only the allowlisted public functions'
);
select is_empty(
  $$ select a.sig from restore_drill_anon_allowlist a
      where pg_catalog.to_regprocedure(a.sig) is null
         or not pg_catalog.has_function_privilege('anon', pg_catalog.to_regprocedure(a.sig), 'EXECUTE')
      order by 1 $$,
  'restored: every allowlisted public function exists and anon can execute it'
);

select * from finish(true);
rollback;
