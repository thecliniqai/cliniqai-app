-- tenant_archive_purge.test.sql — V2-13c plan 13C-04 (SUB-07; SUB §6.3 T9/T11/T12, §6.4, §6.6; D-4, D-5, D-9; T-13C-04, T-13C-05).
--   1. catalogue: the new tables are closed (RLS, no API grant but the owner's read of their deletion request); the two retention
--      rules are seeded dry_run; the service entries are service-role only;
--   2. rules not approved: archive and purge refuse (RETENTION_NOT_APPROVED), nothing changes;
--   3. archive (T9): not without a fresh backup; with it: archived, derived data (message queue, AI calls) deleted, clinical rows
--      intact, access locked, a final export queued; a comped clinic is not archived;
--   4. purge: dry run (eligible clinics only, counts stored, backup requested); approval refused without the typed confirmation,
--      without notices/export unless an override reason; nothing purged before the batch's backup is reported; a dry-run-only batch
--      is never purged; after the backup every purge table is empty for the clinic, the survivors and the tombstone stay, storage is
--      queued, a certificate is written; a second run is a no-op;
--   5. T12: the owner's deletion request needs recent authentication and the exact clinic name.
-- Synthetic data only; the file rolls back.
begin;
select plan(44);

insert into auth.users (id, email) values
  ('13c04000-0000-4000-8000-000000000001', 'c13c04-admin@example.test'),
  ('13c04000-0000-4000-8000-000000000002', 'c13c04-owner-a@example.test'),
  ('13c04000-0000-4000-8000-000000000003', 'c13c04-owner-b@example.test'),
  ('13c04000-0000-4000-8000-000000000004', 'c13c04-owner-c@example.test');
insert into public.platform_admins (user_id) values ('13c04000-0000-4000-8000-000000000001');
insert into public.tenants (id, name) values
  ('13c04000-0000-4000-8000-00000000000a', 'Synthetic 13C-04 Archive Clinic'),
  ('13c04000-0000-4000-8000-00000000000b', 'Synthetic 13C-04 Purge Clinic'),
  ('13c04000-0000-4000-8000-00000000000c', 'Synthetic 13C-04 Comp Clinic'),
  ('13c04000-0000-4000-8000-00000000000d', 'Synthetic 13C-04 Dry-run-only Clinic'),
  ('13c04000-0000-4000-8000-00000000000e', 'Synthetic 13C-04 Comes-back Clinic');
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('13c04000-0000-4000-8000-000000000002', '13c04000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('13c04000-0000-4000-8000-000000000003', '13c04000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B'),
  ('13c04000-0000-4000-8000-000000000004', '13c04000-0000-4000-8000-00000000000d', 'owner', 'Synthetic Owner D'),
  ('13c04000-0000-4000-8000-000000000004', '13c04000-0000-4000-8000-00000000000e', 'owner', 'Synthetic Owner E');
update public.tenant_subscriptions set status = 'expired', expired_at = now() - interval '31 days', access_ends_at = now() - interval '31 days',
       archive_at = now() - interval '1 day', purge_at = now() + interval '149 days'
 where tenant_id in ('13c04000-0000-4000-8000-00000000000a', '13c04000-0000-4000-8000-00000000000c');
update public.tenant_subscriptions set comp_until = now() + interval '30 days' where tenant_id = '13c04000-0000-4000-8000-00000000000c';
update public.tenant_subscriptions set status = 'archived', expired_at = now() - interval '181 days', archived_at = now() - interval '150 days',
       access_ends_at = now() - interval '181 days', archive_at = now() - interval '151 days', purge_at = now() - interval '1 day'
 where tenant_id in ('13c04000-0000-4000-8000-00000000000b', '13c04000-0000-4000-8000-00000000000d', '13c04000-0000-4000-8000-00000000000e');
-- Clinic data (synthetic) for A and B.
insert into public.patients (tenant_id, full_name, phone, created_by)
select t, 'Synthetic Lifecycle Patient ' || g, '+9195' || lpad(g::text, 8, '0'), u
  from (values ('13c04000-0000-4000-8000-00000000000a'::uuid, '13c04000-0000-4000-8000-000000000002'::uuid),
               ('13c04000-0000-4000-8000-00000000000b'::uuid, '13c04000-0000-4000-8000-000000000003'::uuid)) v(t, u),
       generate_series(1, 3) g;
insert into public.communication_queue (tenant_id, channel, message_type, template_id, status)
values ('13c04000-0000-4000-8000-00000000000a', 'whatsapp', 'appointment_reminder', 'synthetic_tpl', 'sent');
insert into public.ai_calls (tenant_id, user_id, feature, provider, model, region, prompt_version, status)
values ('13c04000-0000-4000-8000-00000000000a', '13c04000-0000-4000-8000-000000000002', 'ai.scribe', 'vertex', 'synthetic', 'asia-south1', 'v1', 'ok');
insert into public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type)
values ('13c04000-0000-4000-8000-00000000000b', '13c04000-0000-4000-8000-000000000003', 'owner', 'patient.create', 'patient');
insert into storage.objects (bucket_id, name, metadata)
values ('clinic-records', '13c04000-0000-4000-8000-00000000000b/labs/synthetic.pdf', '{"size": 2048}'),
       -- 13C-06a (adv H1): lab reports live under `tenants/<tenant>/patients/...`.
       ('clinic-records', 'tenants/13c04000-0000-4000-8000-00000000000b/patients/x/labs/report.pdf', '{"size": 4096}');
-- B: the three pre-purge notices sent and an export made; D: neither.
insert into billing_internal.billing_notices (tenant_id, notice, due_on, channel, claimed_at, sent_at)
select '13c04000-0000-4000-8000-00000000000b', n, current_date - d, 'email', now(), now()
  from (values ('purge_30d', 30), ('purge_7d', 7), ('purge_1d', 1)) v(n, d);
insert into public.tenant_exports (tenant_id, trigger, status, completed_at, expires_at)
values ('13c04000-0000-4000-8000-00000000000b', 'archive', 'ready', now() - interval '20 days', now() + interval '10 days');

create function pg_temp.adm(p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims',
      json_build_object('sub', '13c04000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aal', 'aal2')::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
    v_out := coalesce(v_out, 'ok');
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;
create function pg_temp.sys(p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    set local role service_role;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return coalesce(v_out, 'ok');
end;
$f$;

-- 1. Catalogue ---------------------------------------------------------------------------------------------------------
select is_empty(
  $$ select t || ' ' || r || ' ' || p from unnest(array['public.purge_batches', 'public.deletion_certificates', 'ops.backup_requests']) t
      cross join unnest(array['anon', 'authenticated', 'service_role']) r cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
      where has_table_privilege(r, t, p) $$, 'purge batches, certificates and backup requests: no API-role privilege');
select is((select string_agg(key || ':' || mode, ',' order by key) from private.retention_rules where key in ('tenant_archive', 'tenant_purge')),
  'tenant_archive:dry_run,tenant_purge:dry_run', 'both lifecycle rules are seeded dry_run (the PO approves them)');
select is(
  has_function_privilege('authenticated', 'public.tenant_lifecycle_system(text, timestamptz, integer, uuid[])', 'EXECUTE')::text || ':' ||
  has_function_privilege('authenticated', 'public.backup_request_report_system(uuid, boolean, text)', 'EXECUTE')::text || ':' ||
  has_function_privilege('service_role', 'public.tenant_lifecycle_system(text, timestamptz, integer, uuid[])', 'EXECUTE')::text,
  'false:false:true', 'the lifecycle and backup-report entries are service-role only');

-- 2. Not approved ------------------------------------------------------------------------------------------------------
select is(pg_temp.sys($$select public.tenant_lifecycle_system('archive', now())::text$$), 'error:42501:RETENTION_NOT_APPROVED',
  'archive refuses while the rule is not approved');
select is(pg_temp.sys($$select public.tenant_lifecycle_system('purge', now())::text$$), 'error:42501:RETENTION_NOT_APPROVED',
  'purge refuses while the rule is not approved');
-- Approve both (as an admin would through platform.approve_retention_rule after a dry run).
update private.retention_rules set mode = 'live', approved_run_id = gen_random_uuid(), approved_by = '13c04000-0000-4000-8000-000000000001',
       approved_at = now(), approval_note = 'synthetic' where key in ('tenant_archive', 'tenant_purge');

-- 3. Archive -----------------------------------------------------------------------------------------------------------
select is(pg_temp.sys($$select (public.tenant_lifecycle_system('archive', now()) ->> 'tenants')$$), '0',
  'no archive without a backup reported ok');
select is((select status from public.tenant_subscriptions where tenant_id = '13c04000-0000-4000-8000-00000000000a'), 'expired', 'still expired');
select ok(pg_temp.sys($$select public.tenant_lifecycle_system('prepare', now())::text$$) like '%"backups_requested": 1%',
  'prepare asks for one backup (the due clinic; not the comped one)');
select is(pg_temp.sys(format($$select public.backup_request_report_system(%L, true, 'synthetic dump')::text$$,
                        (select b.id from ops.backup_requests b where b.tenant_id = '13c04000-0000-4000-8000-00000000000a'))), '',
  'the reporter (service role) marks it ok');
select is(pg_temp.sys($$select (public.tenant_lifecycle_system('archive', now()) ->> 'tenants')$$), '1', 'one clinic archived');
select is((select status || ':' || (archived_at is not null)::text from public.tenant_subscriptions
            where tenant_id = '13c04000-0000-4000-8000-00000000000a'), 'archived:true', 'status archived');
select is((select count(*)::int from public.communication_queue where tenant_id = '13c04000-0000-4000-8000-00000000000a')
        + (select count(*)::int from public.ai_calls where tenant_id = '13c04000-0000-4000-8000-00000000000a'), 0,
  'derived data (message queue, AI calls) deleted');
select is((select count(*)::int from public.patients where tenant_id = '13c04000-0000-4000-8000-00000000000a'), 3, 'clinical rows intact');
select is(billing_internal.tenant_access_level('13c04000-0000-4000-8000-00000000000a', now()), 'locked', 'access stays locked');
select is((select count(*)::int from public.tenant_exports where tenant_id = '13c04000-0000-4000-8000-00000000000a' and trigger = 'archive'), 1,
  'a final export is queued');
select is((select status from public.tenant_subscriptions where tenant_id = '13c04000-0000-4000-8000-00000000000c'), 'expired',
  'a comped clinic is not archived');

-- 4. Purge -------------------------------------------------------------------------------------------------------------
create temp table c04_dry on commit drop as
  select pg_temp.adm($$select public.platform_purge_dry_run(array['13c04000-0000-4000-8000-00000000000b']::uuid[])::text$$)::jsonb as r;
select is((select (r ->> 'tenants') from c04_dry), '1', 'dry run: one eligible clinic in the batch');
select is((select (b.dry_run -> 'tenants' -> '13c04000-0000-4000-8000-00000000000b' -> 'counts' ->> 'public.patients')::int
             from public.purge_batches b where b.id = (select (r ->> 'batch_id')::uuid from c04_dry)), 3, 'dry-run counts per table stored');
select is((select count(*)::int from ops.backup_requests where batch_id = (select (r ->> 'batch_id')::uuid from c04_dry)), 1,
  'the dry run asks for the batch''s backup');
select is(pg_temp.adm($$select public.platform_purge_dry_run(array['13c04000-0000-4000-8000-00000000000a']::uuid[])::text$$),
  'error:P0001:NOTHING_TO_PURGE', 'a clinic before its purge horizon is not eligible');
select is(pg_temp.adm(format($$select public.platform_approve_purge(%L, 'PURGE 2 CLINICS', 'reviewed')::text$$, (select r ->> 'batch_id' from c04_dry))),
  'error:P0001:PURGE_CONFIRMATION_MISMATCH', 'approval needs the exact typed confirmation');
select is(pg_temp.adm(format($$select public.platform_approve_purge(%L, 'PURGE 1 CLINICS', 'reviewed counts')::text$$, (select r ->> 'batch_id' from c04_dry))) like '%approved%',
  true, 'approval with the confirmation, a reason, notices sent and an export');
select is(pg_temp.sys($$select (public.tenant_lifecycle_system('purge', now()) ->> 'rows')$$), '0',
  'nothing is purged before the batch''s backup is reported');
select is((select count(*)::int from public.patients where tenant_id = '13c04000-0000-4000-8000-00000000000b'), 3, 'B is intact so far');
-- D: a dry run that is never approved (it lacks notices and an export) is never purged.
create temp table c04_dry_d on commit drop as
  select pg_temp.adm($$select public.platform_purge_dry_run(array['13c04000-0000-4000-8000-00000000000d']::uuid[])::text$$)::jsonb as r;
select is(pg_temp.adm(format($$select public.platform_approve_purge(%L, 'PURGE 1 CLINICS', 'reviewed')::text$$, (select r ->> 'batch_id' from c04_dry_d))),
  'error:P0001:PURGE_PRECONDITIONS', 'no notices and no export: refused without an override reason');
update ops.backup_requests set status = 'ok', reported_at = now() where status = 'pending' and batch_id is not null;
do $$ begin for i in 1..10 loop perform pg_temp.sys($q$select public.tenant_lifecycle_system('purge', now(), 500)::text$q$); end loop; end $$;
select is((select coalesce(string_agg(t.schema_name || '.' || t.table_name || '=' || n, ','), '') from (
             select t.*, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I where tenant_id = %L',
               t.schema_name, t.table_name, '13c04000-0000-4000-8000-00000000000b'), false, true, '')))[1]::text::int as n
               from private.purge_tables() t) t where n > 0), '', 'every purge table is empty for the purged clinic');
select is((select count(*)::int from public.memberships where tenant_id = '13c04000-0000-4000-8000-00000000000d'), 1,
  'the dry-run-only batch was never purged (its owner membership is still there)');
select is((select (t.purged_at is not null)::text || ':' || t.name || ':' || coalesce(t.phone, 'null') from public.tenants t
            where t.id = '13c04000-0000-4000-8000-00000000000b'), 'true:Synthetic 13C-04 Purge Clinic:null', 'the tombstone stays (name, purged_at)');
select is((select status from public.tenant_subscriptions where tenant_id = '13c04000-0000-4000-8000-00000000000b'), 'purged', 'status purged');
select is((select count(*)::int from public.subscription_events where tenant_id = '13c04000-0000-4000-8000-00000000000b' and type = 'subscription.purged'), 1,
  'survivor: the subscription events stay, with subscription.purged');
select is((select (counts ->> 'public.patients')::int || ':' || storage_objects || ':' || backup_retention_note from public.deletion_certificates
            where tenant_id = '13c04000-0000-4000-8000-00000000000b'), '3:2:Copies may persist in encrypted backups for up to 30 days.',
  'the deletion certificate carries the counts, the objects and the backup note');
select is((select count(*)::int from ops.storage_deletions where tenant_id = '13c04000-0000-4000-8000-00000000000b' and reason = 'tenant_purge'), 2,
  'both stored objects (incl. the tenants/<id>/ lab report) are queued for deletion');
select is((select status from public.purge_batches where id = (select (r ->> 'batch_id')::uuid from c04_dry)), 'done', 'the batch is done');
select is(pg_temp.sys($$select (public.tenant_lifecycle_system('purge', now()) ->> 'rows')$$), '0', 'a second run is a no-op');
-- 13C-06a (adv H3, iso H-2): a clinic re-purchased between approval and purge is dropped, never touched.
create temp table c04_dry_e on commit drop as
  select pg_temp.adm($$select public.platform_purge_dry_run(array['13c04000-0000-4000-8000-00000000000e']::uuid[])::text$$)::jsonb as r;
select is(pg_temp.adm(format($$select (public.platform_approve_purge(%L, 'PURGE 1 CLINICS', 'reviewed', 'synthetic override') ->> 'status')$$,
            (select r ->> 'batch_id' from c04_dry_e))), 'approved', 'E approved (with an override)');
update public.tenant_subscriptions set status = 'active', current_period_start = now(), current_period_end = now() + interval '30 days',
       access_ends_at = now() + interval '31 days' where tenant_id = '13c04000-0000-4000-8000-00000000000e';
update ops.backup_requests set status = 'ok', reported_at = now() where status = 'pending' and batch_id is not null;
do $$ begin for i in 1..3 loop perform pg_temp.sys($q$select public.tenant_lifecycle_system('purge', now(), 500)::text$q$); end loop; end $$;
select is((select count(*)::int from public.memberships where tenant_id = '13c04000-0000-4000-8000-00000000000e'), 1,
  'the re-purchased clinic keeps its rows');
select is((select status || ':' || cancelled_reason from public.purge_batches where id = (select (r ->> 'batch_id')::uuid from c04_dry_e)),
  'cancelled:every clinic came back', 'its batch is cancelled');
select is((select count(*)::int from public.platform_audit_log where action = 'lifecycle.purge_tenant_dropped'
            and target_tenant_id = '13c04000-0000-4000-8000-00000000000e'), 1, 'the drop is audited');
select is((select count(*)::int from public.purge_batches b where b.dry_run::text like '%owner_email%'
            and b.id = (select (r ->> 'batch_id')::uuid from c04_dry)), 0, 'the owner address left the finished batch (iso M-1)');
-- 13C-06a (iso H-1, adv M1): an expired export is retired and its part queued for deletion.
insert into storage.objects (bucket_id, name, metadata)
select 'tenant-exports', '13c04000-0000-4000-8000-00000000000a/' || e.id || '/data.zip', '{"size": 10}'
  from public.tenant_exports e where e.tenant_id = '13c04000-0000-4000-8000-00000000000a' limit 1;
update public.tenant_exports set status = 'ready', completed_at = now() - interval '31 days', expires_at = now() - interval '1 day'
 where tenant_id = '13c04000-0000-4000-8000-00000000000a';
select lives_ok($$select public.tenant_lifecycle_system('prepare', now())$$, 'prepare runs the export expiry');
select is((select string_agg(status, ',') from public.tenant_exports where tenant_id = '13c04000-0000-4000-8000-00000000000a'), 'expired',
  'the export past its 30 days is expired');
select is((select count(*)::int from ops.storage_deletions where tenant_id = '13c04000-0000-4000-8000-00000000000a' and reason = 'export_expired'), 1,
  'its part is queued for deletion');
select is((select count(*)::int from public.platform_audit_log where action in ('lifecycle.purge_dry_run', 'lifecycle.purge_approved')), 5,
  'dry runs and the approval are in the platform audit trail');

-- 5. T12 ---------------------------------------------------------------------------------------------------------------
select throws_ok(
  $$ select set_config('request.jwt.claims', json_build_object('sub', '13c04000-0000-4000-8000-000000000002', 'role', 'authenticated', 'aal', 'aal1')::text, true);
     set local role authenticated; select public.request_clinic_deletion('Synthetic 13C-04 Archive Clinic') $$,
  'P0001', 'RECENT_AUTH_REQUIRED', 'a deletion request without recent authentication is refused');
reset role;

select * from finish();
rollback;
