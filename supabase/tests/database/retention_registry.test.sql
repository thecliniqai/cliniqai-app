-- retention_registry.test.sql — V2-13 13-01 (migration 000177; P1-17, C28, C29, D-1, D-3; 12B FF-2).
--   1. the registry: 20 rules, one per category of the adopted schedule, all dry_run, proposed by the migration, each executor a
--      private.ret_* function; no API role reads the registry, the runs or the storage queue.
--   2. tracer: command_results_30d in dry run reports the fixture's 3 old rows and deletes nothing.
--   3. every rule's dry-run count equals the rows its live executor processes (live run inside a rolled-back subtransaction, batches
--      of 2 until a short batch), and a second live pass processes nothing (idempotent).
--   4. the clinical horizon: 7 years after the last visit (clinic setting 3..10); under 18 at the last visit, also not before the 21st
--      birthday; not before 8 years after the newest invoice.
--   5. live is refused unless private.retention_execute runs an approved rule (executor called directly: RETENTION_LIVE_REFUSED;
--      retention_execute of a dry_run rule: RETENTION_NOT_APPROVED).
--   6. the sweep step creates one run per rule for the IST day, dry runs finish in one step, a rerun of the day changes nothing.
--   7. the clinic setting: retention_settings_set is the owner's (3..10); the table has no tenant write; members read it.
-- The file rolls back. Synthetic data only.
begin;
select plan(62);
-- V2-14 000201 (D-9, SEC-14-019): the sensitive commands refuse a JWT whose session is not live. Every user this file creates gets a
-- live auth.sessions row with id = user id, and the claims below carry it as session_id (rolled back with the file).
create function pg_temp.b3_live_session() returns trigger language plpgsql as $b3$
begin
  insert into auth.sessions (id, user_id, created_at, updated_at) values (new.id, new.id, now(), now()) on conflict do nothing;
  return new;
end
$b3$;
create trigger b3_live_session after insert on auth.users for each row execute function pg_temp.b3_live_session();

-- Fixtures ------------------------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('e7e00000-0000-4000-8000-000000000101', 'e7e-owner-a@example.test'),
  ('e7e00000-0000-4000-8000-000000000102', 'e7e-doctor-a@example.test'),
  ('e7e00000-0000-4000-8000-000000000103', 'e7e-receptionist-a@example.test'),
  ('e7e00000-0000-4000-8000-000000000104', 'e7e-removed-a@example.test'),
  ('e7e00000-0000-4000-8000-000000000201', 'e7e-owner-b@example.test');
insert into public.tenants (id, name, timezone) values
  ('e7e00000-0000-4000-8000-00000000000a', 'Synthetic 000177 Retention A', 'Asia/Kolkata'),
  ('e7e00000-0000-4000-8000-00000000000b', 'Synthetic 000177 Retention B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-00000000000b') and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name, status, removed_at) values
  ('e7e00000-0000-4000-8000-000000000101', 'e7e00000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A', 'active', null),
  ('e7e00000-0000-4000-8000-000000000102', 'e7e00000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor A', 'active', null),
  ('e7e00000-0000-4000-8000-000000000103', 'e7e00000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A', 'active', null),
  ('e7e00000-0000-4000-8000-000000000104', 'e7e00000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Removed Nurse', 'removed', now() - interval '2 years'),
  ('e7e00000-0000-4000-8000-000000000201', 'e7e00000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B', 'active', null);
-- Clinic B keeps clinical records 10 years.
insert into public.tenant_retention_settings (tenant_id, clinical_years) values ('e7e00000-0000-4000-8000-00000000000b', 10);

-- Patients: P1 adult, last visit 8 y ago (past); P2 child of 10 at a visit 8 y ago (kept to 21); P3 recent visit; P4 clinic B 8 y ago
-- (10-year setting: kept); P5 visit 8 y ago, invoice 5 y ago (billing keeps it); P6 anonymised 2 years ago (consent tombstone rule).
insert into public.patients (id, tenant_id, full_name, phone, created_by, created_at, date_of_birth, anonymised_at) values
  ('e7e00000-0000-4000-8000-000000001001', 'e7e00000-0000-4000-8000-00000000000a', 'Synthetic Retention One', '+919000017101', 'e7e00000-0000-4000-8000-000000000101', now() - interval '9 years', '1970-01-01', null),
  ('e7e00000-0000-4000-8000-000000001002', 'e7e00000-0000-4000-8000-00000000000a', 'Synthetic Retention Child', '+919000017102', 'e7e00000-0000-4000-8000-000000000101', now() - interval '9 years', (now() - interval '18 years')::date, null),
  ('e7e00000-0000-4000-8000-000000001003', 'e7e00000-0000-4000-8000-00000000000a', 'Synthetic Retention Recent', '+919000017103', 'e7e00000-0000-4000-8000-000000000101', now() - interval '9 years', '1980-01-01', null),
  ('e7e00000-0000-4000-8000-000000002001', 'e7e00000-0000-4000-8000-00000000000b', 'Synthetic Retention B', '+919000017104', 'e7e00000-0000-4000-8000-000000000201', now() - interval '9 years', '1970-01-01', null),
  ('e7e00000-0000-4000-8000-000000001005', 'e7e00000-0000-4000-8000-00000000000a', 'Synthetic Retention Billed', '+919000017105', 'e7e00000-0000-4000-8000-000000000101', now() - interval '9 years', '1970-01-01', null),
  ('e7e00000-0000-4000-8000-000000001006', 'e7e00000-0000-4000-8000-00000000000a', 'Erased patient', '', 'e7e00000-0000-4000-8000-000000000101', now() - interval '12 years', null, now() - interval '2 years');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by, status, scheduled_at, created_at) values
  ('e7e00000-0000-4000-8000-000000003001', 'e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000001001', 'e7e00000-0000-4000-8000-000000000102', 'scheduled', 'e7e00000-0000-4000-8000-000000000101', 'cancelled', now() - interval '8 years', now() - interval '8 years'),
  ('e7e00000-0000-4000-8000-000000003002', 'e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000001002', 'e7e00000-0000-4000-8000-000000000102', 'scheduled', 'e7e00000-0000-4000-8000-000000000101', 'cancelled', now() - interval '8 years', now() - interval '8 years'),
  ('e7e00000-0000-4000-8000-000000003003', 'e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000001003', 'e7e00000-0000-4000-8000-000000000102', 'scheduled', 'e7e00000-0000-4000-8000-000000000101', 'cancelled', now() - interval '1 month', now() - interval '1 month'),
  ('e7e00000-0000-4000-8000-000000003004', 'e7e00000-0000-4000-8000-00000000000b', 'e7e00000-0000-4000-8000-000000002001', 'e7e00000-0000-4000-8000-000000000201', 'scheduled', 'e7e00000-0000-4000-8000-000000000201', 'cancelled', now() - interval '8 years', now() - interval '8 years'),
  ('e7e00000-0000-4000-8000-000000003005', 'e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000001005', 'e7e00000-0000-4000-8000-000000000102', 'scheduled', 'e7e00000-0000-4000-8000-000000000101', 'cancelled', now() - interval '8 years', now() - interval '8 years');
insert into public.invoices (id, tenant_id, visit_id, patient_id, invoice_number, created_at) values
  ('e7e00000-0000-4000-8000-000000004005', 'e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000003005', 'e7e00000-0000-4000-8000-000000001005', 'E7E-0001', now() - interval '5 years');
insert into public.patient_documents (id, tenant_id, patient_id, title, original_filename, storage_path, file_size_bytes, mime_type, uploaded_by) values
  ('e7e00000-0000-4000-8000-000000005001', 'e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000001001', 'Synthetic report', 'r.pdf',
   'tenants/e7e00000-0000-4000-8000-00000000000a/patients/e7e00000-0000-4000-8000-000000001001/labs/r.pdf', 10, 'application/pdf', 'e7e00000-0000-4000-8000-000000000101');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by) values
  ('e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000001006', 'treatment', 'granted', 'e7e00000-0000-4000-8000-000000000101');

-- Housekeeping rows: two of each kind are old, one is current.
insert into public.communication_queue (tenant_id, channel, message_type, template_id, status, recipient_phone, created_at, updated_at) values
  ('e7e00000-0000-4000-8000-00000000000a', 'in_app', 'synthetic', 'synthetic', 'cancelled', null, now() - interval '13 months', now() - interval '13 months'),
  ('e7e00000-0000-4000-8000-00000000000a', 'in_app', 'synthetic', 'synthetic', 'cancelled', null, now() - interval '14 months', now() - interval '14 months'),
  ('e7e00000-0000-4000-8000-00000000000a', 'whatsapp', 'synthetic', 'synthetic', 'cancelled', '+919000017199', now() - interval '40 days', now() - interval '40 days'),
  ('e7e00000-0000-4000-8000-00000000000a', 'in_app', 'synthetic', 'synthetic', 'pending', null, now(), now());
insert into public.in_app_notifications (tenant_id, recipient_role, category, event_type, title, message, created_at) values
  ('e7e00000-0000-4000-8000-00000000000a', 'owner', 'system', 'synthetic', 'Synthetic', 'Synthetic', now() - interval '13 months'),
  ('e7e00000-0000-4000-8000-00000000000a', 'owner', 'system', 'synthetic', 'Synthetic', 'Synthetic', now());
insert into public.document_share_tokens (tenant_id, document_id, resource_type, resource_id, token_hash, expires_at, created_by) values
  ('e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000005001', 'patient_document', 'e7e00000-0000-4000-8000-000000005001', repeat('e', 64), now() - interval '40 days', 'e7e00000-0000-4000-8000-000000000101'),
  ('e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000005001', 'patient_document', 'e7e00000-0000-4000-8000-000000005001', repeat('f', 64), now() + interval '1 day', 'e7e00000-0000-4000-8000-000000000101');
insert into private.command_results (tenant_id, client_request_id, command, actor_id, request_hash, result, created_at) values
  ('e7e00000-0000-4000-8000-00000000000a', gen_random_uuid(), 'public.synthetic', 'e7e00000-0000-4000-8000-000000000101', 'h', '{}', now() - interval '31 days'),
  ('e7e00000-0000-4000-8000-00000000000a', gen_random_uuid(), 'public.synthetic', 'e7e00000-0000-4000-8000-000000000101', 'h', '{}', now() - interval '32 days'),
  ('e7e00000-0000-4000-8000-00000000000b', gen_random_uuid(), 'public.synthetic', 'e7e00000-0000-4000-8000-000000000201', 'h', '{}', now() - interval '60 days'),
  ('e7e00000-0000-4000-8000-00000000000a', gen_random_uuid(), 'public.synthetic', 'e7e00000-0000-4000-8000-000000000101', 'h', '{}', now());
insert into public.ai_usage_monthly (tenant_id, period, feature, units) values
  ('e7e00000-0000-4000-8000-00000000000a', to_char(now() - interval '15 months', 'YYYY-MM'), 'ai.scribe', 3),
  ('e7e00000-0000-4000-8000-00000000000a', to_char(now(), 'YYYY-MM'), 'ai.scribe', 1);
insert into ops.error_events (fingerprint, occurred_on, last_seen, environment, error_name, message) values
  (repeat('7', 64), current_date - 40, now() - interval '40 days', 'test', 'SyntheticError', 'synthetic'),
  (repeat('8', 64), current_date, now(), 'test', 'SyntheticError', 'synthetic');
-- An audit day 4 years ago, sealed; a platform day 2 years ago, sealed.
insert into public.audit_logs (tenant_id, actor_id, actor_role, action, entity_type, occurred_at) values
  ('e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-000000000101', 'owner', 'e7e.old', 'clinic', now() - interval '4 years');
insert into public.platform_audit_log (actor_id, channel, action, occurred_at) values
  ('e7e00000-0000-4000-8000-000000000101', 'sql', 'e7e.old', now() - interval '2 years');
select ops.seal_audit_day(private.ist_day(now() - interval '4 years'));
select ops.seal_audit_day(private.ist_day(now() - interval '2 years'));

-- Live total of one rule, in a subtransaction that is always rolled back: approve it, run batches of 2 until a short batch, then
-- one more pass (must process 0). Returns 'total/second_pass'.
create function pg_temp.live_total(p_rule text) returns text language plpgsql as $f$
declare
  v_total bigint := 0;
  v_rows bigint;
  v_second bigint;
  v_guard int := 0;
begin
  begin
    insert into ops.retention_runs (id, rule_key, mode, source, run_day, as_of, status, finished_at)
    values ('e7e00000-0000-4000-8000-0000000009ff', p_rule, 'dry_run', 'manual', current_date, now(), 'done', now());
    update private.retention_rules set mode = 'live', approved_run_id = 'e7e00000-0000-4000-8000-0000000009ff',
           approved_by = 'e7e00000-0000-4000-8000-000000000101', approved_at = now() where key = p_rule;
    loop
      v_rows := (private.retention_execute(p_rule, 'live', now(), 2) ->> 'rows')::bigint;
      v_total := v_total + v_rows;
      v_guard := v_guard + 1;
      exit when v_rows < 2 or v_guard > 1000;
    end loop;
    v_second := (private.retention_execute(p_rule, 'live', now(), 2) ->> 'rows')::bigint;
    raise exception 'rollback' using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    null;
  end;
  return v_total || '/' || v_second;
end;
$f$;
create function pg_temp.dry(p_rule text) returns bigint language sql as $f$
  select (private.retention_execute(p_rule, 'dry_run', now(), 1) ->> 'rows')::bigint
$f$;

-- 1. Registry ---------------------------------------------------------------------------------------------------------------------------------
select is((select count(*)::int from private.retention_rules), 30, 'thirty rules (V2-13b adds six, 000186; V2-13c adds tenant_archive and tenant_purge, 000303; 000209 adds whatsapp_reply_guards_1d; 000212 adds doctor_signature_captures_1d)');
select is((select count(*)::int from private.retention_rules where mode = 'dry_run' and approved_run_id is null), 30, 'all seeded in dry_run, unapproved');
select is((select count(*)::int from private.retention_rules where proposed_by = 'migration:000177_retention_registry'), 20, 'proposed by the migration');
select set_eq($$select distinct category from private.retention_rules$$,
  array['clinical', 'billing', 'identity', 'communications', 'consent', 'share_tokens', 'ai_metadata', 'command_replay', 'rate_limits',
        'clinic_audit', 'platform_logs', 'error_events', 'removed_staff', 'backups'],
  'every category of the adopted schedule has a rule');
select is_empty($$select key from private.retention_rules r join pg_proc p on p.oid = r.executor
                   where p.pronamespace <> 'private'::regnamespace or p.proname <> 'ret_' || r.key$$,
  'each executor is private.ret_<rule key>');
select set_eq($$select key || '=' || horizon::text from private.retention_rules
                where key in ('communications_12m', 'communications_phi_30d', 'command_results_30d', 'ai_calls_90d', 'audit_logs_3y', 'platform_audit_1y', 'billing_8y', 'clinical_files_horizon')$$,
  array['communications_12m=1 year', 'communications_phi_30d=30 days', 'command_results_30d=30 days', 'ai_calls_90d=90 days',
        'audit_logs_3y=3 years', 'platform_audit_1y=1 year', 'billing_8y=8 years', 'clinical_files_horizon=7 years'],
  'horizons match the schedule');
select ok(not has_table_privilege('service_role', 'private.retention_rules', 'SELECT') and not has_table_privilege('authenticated', 'private.retention_rules', 'SELECT')
          and not has_table_privilege('service_role', 'ops.retention_runs', 'SELECT') and not has_table_privilege('service_role', 'ops.storage_deletions', 'SELECT'),
  'no API role reads the registry, the runs or the storage queue');

-- 2. Tracer -----------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.dry('command_results_30d'), 3::bigint, 'tracer: command_results_30d in dry run reports the 3 old rows');
select is((select count(*)::int from private.command_results where command = 'public.synthetic'), 4, '... and deletes nothing');

-- 3. Dry == live, idempotent -----------------------------------------------------------------------------------------------------------------------
select is(pg_temp.live_total(r.key), pg_temp.dry(r.key) || '/0', r.key || ': the live run processes exactly the dry-run count, a second pass nothing')
  from private.retention_rules r order by r.sort;

-- 4. The clinical horizon -------------------------------------------------------------------------------------------------------------------------
select set_eq($$select patient_id from private.patient_horizons(now()) where horizon_at <= now()
                 and tenant_id in ('e7e00000-0000-4000-8000-00000000000a', 'e7e00000-0000-4000-8000-00000000000b')$$,
  array['e7e00000-0000-4000-8000-000000001001'::uuid, 'e7e00000-0000-4000-8000-000000001006'::uuid],
  'past the horizon: the adult seen 8 years ago and the patient with no visit registered 12 years ago; not the child (21st birthday), the recent visit, clinic B (10 years) or the billed patient (invoice + 8 years)');
select ok((select horizon_at from private.patient_horizons(now()) where patient_id = 'e7e00000-0000-4000-8000-000000001002')
          between (now() - interval '18 years')::date + interval '21 years' - interval '1 day' and (now() - interval '18 years')::date + interval '21 years' + interval '1 day',
  'minors rule: a child of 10 at the last visit is kept until the 21st birthday');
select ok((select horizon_at from private.patient_horizons(now()) where patient_id = 'e7e00000-0000-4000-8000-000000001005')
          > now() + interval '2 years', 'a patient with an invoice 5 years ago is kept until 8 years after it');
select is(pg_temp.dry('patient_identity_horizon'), 1::bigint, 'identity: one patient to anonymise (the anonymised one is not counted again)');
select is((private.retention_execute('clinical_files_horizon', 'dry_run', now(), 1) ->> 'objects')::int, 1, 'clinical files: the adult''s uploaded report is the one object');

-- 5. Live refused without approval ---------------------------------------------------------------------------------------------------------
select throws_ok($$select private.ret_command_results_30d('live', now(), 10)$$, '42501', 'RETENTION_LIVE_REFUSED',
  'an executor called directly in live mode is refused');
select throws_ok($$select private.retention_execute('command_results_30d', 'live', now(), 10)$$, '42501', 'RETENTION_NOT_APPROVED',
  'retention_execute refuses live for a dry_run rule');
select is((select count(*)::int from private.command_results where command = 'public.synthetic'), 4, 'nothing was deleted');
select ok(not has_function_privilege('service_role', 'private.retention_execute(text, text, timestamptz, integer)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'private.retention_execute(text, text, timestamptz, integer)', 'EXECUTE'),
  'retention_execute: postgres only');

-- 6. The sweep step -------------------------------------------------------------------------------------------------------------------------------
create function pg_temp.sweep_until_done() returns int language plpgsql as $f$
declare v int := 0; v_res jsonb;
begin
  loop
    v_res := private.retention_sweep_step(now(), 50);
    exit when (v_res ->> 'done')::boolean or v > 100;
    v := v + 1;
  end loop;
  return v;
end;
$f$;
select is(pg_temp.sweep_until_done(), 30, 'the day''s sweep runs one dry-run step per rule');
select is((select count(*)::int from ops.retention_runs where source = 'sweep' and run_day = private.ist_day(now()) and status = 'done' and mode = 'dry_run'), 30,
  'one finished dry run per rule for the IST day');
select is(pg_temp.sweep_until_done(), 0, 'a rerun of the day does nothing');
select is((select row_count from ops.retention_runs where source = 'sweep' and run_day = private.ist_day(now()) and rule_key = 'command_results_30d'), 3::bigint,
  'the run records the counts');
select is((select count(*)::int from private.command_results where command = 'public.synthetic'), 4, 'the dry sweep deleted nothing');

-- 7. The clinic setting -----------------------------------------------------------------------------------------------------------------------
create function pg_temp.as_user(p_user text, p_header text, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'session_id', p_user, 'role', 'authenticated')::text, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', p_header)::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
select is(pg_temp.as_user('e7e00000-0000-4000-8000-000000000101', 'e7e00000-0000-4000-8000-00000000000a',
  $$select (public.retention_settings_set('e7e00000-0000-4000-8000-00000000000a', 2, gen_random_uuid()))::text$$),
  'error:P0001:INPUT_INVALID', 'below the 3-year floor is refused (C29)');
select is(pg_temp.as_user('e7e00000-0000-4000-8000-000000000101', 'e7e00000-0000-4000-8000-00000000000a',
  $$select (public.retention_settings_set('e7e00000-0000-4000-8000-00000000000a', 11, gen_random_uuid()))::text$$),
  'error:P0001:INPUT_INVALID', 'above 10 years is refused');
select is(pg_temp.as_user('e7e00000-0000-4000-8000-000000000102', 'e7e00000-0000-4000-8000-00000000000a',
  $$select (public.retention_settings_set('e7e00000-0000-4000-8000-00000000000a', 5, gen_random_uuid()))::text$$),
  'error:42501:FORBIDDEN', 'a doctor cannot set the retention');
select is(pg_temp.as_user('e7e00000-0000-4000-8000-000000000101', 'e7e00000-0000-4000-8000-00000000000a',
  $$select (public.retention_settings_set('e7e00000-0000-4000-8000-00000000000a', 5, 'e7e00000-0000-4000-8000-0000000007a1') ->> 'clinical_years')$$),
  '5', 'the owner sets 5 years');
select is(private.clinical_years('e7e00000-0000-4000-8000-00000000000a'), 5, '... stored');
select is(pg_temp.as_user('e7e00000-0000-4000-8000-000000000201', 'e7e00000-0000-4000-8000-00000000000b',
  $$select (public.retention_settings_set('e7e00000-0000-4000-8000-00000000000a', 9, gen_random_uuid()))::text$$),
  'error:42501:FORBIDDEN', 'another clinic''s owner cannot set it (the clinic comes from the session)');
select is(pg_temp.as_user('e7e00000-0000-4000-8000-000000000103', 'e7e00000-0000-4000-8000-00000000000a',
  $$select clinical_years::text from public.tenant_retention_settings$$), '5', 'a receptionist (privacy:request) reads the setting');
select is(pg_temp.as_user('e7e00000-0000-4000-8000-000000000101', 'e7e00000-0000-4000-8000-00000000000a',
  $$update public.tenant_retention_settings set clinical_years = 3 returning 1$$),
  'error:42501:permission denied for table tenant_retention_settings', 'no member writes the table directly');
select is((select count(*)::int from public.audit_logs where action = 'privacy.retention.updated' and tenant_id = 'e7e00000-0000-4000-8000-00000000000a'), 1,
  'the change is audited');

select * from finish();
rollback;
