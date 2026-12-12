-- security_fixes_14.test.sql — V2-14 lane B3 (migrations 000201_security_fixes, 000202_contract_cleanup).
--
-- 1. SEC-14-014: public.normalize_indian_phone_e164 has a pinned, empty search_path and still normalises.
-- 2. Jobs (04-07/04-07b inherited): IND L5 the dead_letter rule does not count reaper-failed (outcome_unknown) webhook rows;
--    ops.backup_runner_stale counts pg_cron passes only; ops.cleanup keeps the newest ok pg_cron pass, so runner_stale's
--    last_ok_at stays set; ops.replay_job resets deferrals with attempts.
-- 3. 09B S-3: public.record_vitals (definer command: active clinic, vitals:edit, merge, BMI, recorder = session, ranges,
--    audit) and UPDATE (vitals) on clinical_notes revoked from authenticated.
-- 4. 09B S-4: save_consultation_draft validates specialty_data per specialty (empty, GP, dental, paediatrics shapes only).
-- 5. 08 S-11: authenticated holds no UPDATE on queue_tokens (the commands stamp called_at/completed_at; priority is set at
--    check-in by the commands).
-- 6. vault.decrypted_secrets: the only app-schema readers are two postgres-owned definer functions; no API role but the
--    platform-granted service_role can read Vault (residual, see the lane notes).
-- 7. 000202: the redundant ops.jobs index jobs_tenant_id is gone; jobs_tenant_last_claimed_at leads with tenant_id.
-- 8. SEC-14-B2-01 (PO-21): a provider sync never puts a clinic with no stored price on an add-on price; a base plan still fills it.
-- Synthetic data only; the file rolls back.
begin;
select plan(62);

-- Fixtures -----------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('c1400000-0000-4000-8000-000000000101', 'c140-owner-a@example.test'),
  ('c1400000-0000-4000-8000-000000000102', 'c140-doctor-a@example.test'),
  ('c1400000-0000-4000-8000-000000000104', 'c140-nurse-a@example.test'),
  ('c1400000-0000-4000-8000-000000000105', 'c140-receptionist-a@example.test'),
  ('c1400000-0000-4000-8000-000000000201', 'c140-owner-b@example.test');
insert into public.tenants (id, name) values
  ('c1400000-0000-4000-8000-00000000000a', 'Synthetic 14-B3 Clinic A'),
  ('c1400000-0000-4000-8000-00000000000b', 'Synthetic 14-B3 Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-00000000000b');
insert into public.memberships (user_id, tenant_id, role) values
  ('c1400000-0000-4000-8000-000000000101', 'c1400000-0000-4000-8000-00000000000a', 'owner'),
  ('c1400000-0000-4000-8000-000000000102', 'c1400000-0000-4000-8000-00000000000a', 'doctor'),
  ('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-00000000000a', 'nurse'),
  ('c1400000-0000-4000-8000-000000000105', 'c1400000-0000-4000-8000-00000000000a', 'receptionist'),
  ('c1400000-0000-4000-8000-000000000201', 'c1400000-0000-4000-8000-00000000000b', 'owner');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1400000-0000-4000-8000-000000001001', 'c1400000-0000-4000-8000-00000000000a', 'Synthetic Fix Patient', '+919000014001',
   'c1400000-0000-4000-8000-000000000101'),
  ('c1400000-0000-4000-8000-000000001002', 'c1400000-0000-4000-8000-00000000000b', 'Synthetic Fix Patient B', '+919000014002',
   'c1400000-0000-4000-8000-000000000201');
-- V1 2001 waiting (vitals), V2 2002 in consultation (draft), V3 2003 sealed, VB 3001 clinic B.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by) values
  ('c1400000-0000-4000-8000-000000002001', 'c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000001001', 'c1400000-0000-4000-8000-000000000102', 'walk_in', 'waiting', 'c1400000-0000-4000-8000-000000000101'),
  ('c1400000-0000-4000-8000-000000002002', 'c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000001001', 'c1400000-0000-4000-8000-000000000102', 'walk_in', 'in_consultation', 'c1400000-0000-4000-8000-000000000101'),
  ('c1400000-0000-4000-8000-000000002003', 'c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000001001', 'c1400000-0000-4000-8000-000000000102', 'walk_in', 'in_consultation', 'c1400000-0000-4000-8000-000000000101'),
  ('c1400000-0000-4000-8000-000000003001', 'c1400000-0000-4000-8000-00000000000b', 'c1400000-0000-4000-8000-000000001002', 'c1400000-0000-4000-8000-000000000201', 'walk_in', 'waiting', 'c1400000-0000-4000-8000-000000000201');
insert into public.queue_tokens (id, tenant_id, visit_id, token_number, date, priority) values
  ('c1400000-0000-4000-8000-000000004001', 'c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000002001', 1, current_date, 'normal');

-- Runs one statement under a real principal; 'ok:<result>' or 'error:<sqlstate>:<message>'.
create function pg_temp.act(p_db_role text, p_user uuid, p_tenant uuid, p_sql text) returns text language plpgsql as $f$
declare
  v_res text;
begin
  begin
    perform set_config('request.jwt.claims', case when p_user is null then json_build_object('role', p_db_role)::text
                                                  else json_build_object('sub', p_user, 'role', 'authenticated')::text end, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', p_tenant)::text, true);
    if p_db_role <> 'postgres' then
      execute 'set local role ' || quote_ident(p_db_role);
    end if;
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
-- The signature is written under the doctor's own session (09A R-15).
do $do$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', 'c1400000-0000-4000-8000-000000000102', 'role', 'authenticated')::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'c1400000-0000-4000-8000-00000000000a')::text, true);
  update public.visits set status = 'completed', signed_at = now(), signed_by = 'c1400000-0000-4000-8000-000000000102'
   where id = 'c1400000-0000-4000-8000-000000002003';
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
end
$do$;
create function pg_temp.vitals(p_user uuid, p_visit uuid, p_vitals jsonb, p_tenant uuid default 'c1400000-0000-4000-8000-00000000000a') returns text language sql as $f$
  select pg_temp.act('authenticated', p_user, p_tenant,
    format('select public.record_vitals(%L, %L, %L::jsonb)::text', p_tenant, p_visit, p_vitals))
$f$;
create function pg_temp.stored(p_visit uuid) returns jsonb language sql as $f$
  select vitals from public.clinical_notes where visit_id = p_visit
$f$;
create function pg_temp.save(p_patch jsonb) returns text language sql as $f$
  select pg_temp.act('authenticated', 'c1400000-0000-4000-8000-000000000102', 'c1400000-0000-4000-8000-00000000000a',
    format('select (public.save_consultation_draft(%L, %L, %s, %L::jsonb, %L) ->> ''draft_version'')',
           'c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000002002',
           (select draft_version from public.clinical_notes where visit_id = 'c1400000-0000-4000-8000-000000002002'),
           p_patch, gen_random_uuid()))
$f$;

-- 1. SEC-14-014 ------------------------------------------------------------------------------------------------------
select is((select proconfig from pg_proc where oid = 'public.normalize_indian_phone_e164(text)'::regprocedure),
  array['search_path=""'], 'SEC-14-014: normalize_indian_phone_e164 pins an empty search_path');
select is(public.normalize_indian_phone_e164('+91 98765 43210'), '+919876543210', 'normalise: +91 and 10 digits -> E.164');
select is(public.normalize_indian_phone_e164('09876543210'), '+919876543210', 'normalise: 11 digits with 0 -> E.164');
select is(public.normalize_indian_phone_e164(' 040 2345 6789 '), '040 2345 6789', 'normalise: a landline is kept trimmed');

-- 2. Jobs ------------------------------------------------------------------------------------------------------------
-- IND L5: a webhook row the reaper failed (outcome_unknown, retried by the claim) is not a dead letter; a real failure is.
insert into public.webhook_subscriptions (id, tenant_id, endpoint_url, event_types, signing_secret) values
  ('c1400000-0000-4000-8000-000000005001', 'c1400000-0000-4000-8000-00000000000a', 'https://hooks.example.test/c140', array['ping'], 'synthetic-secret-c140');
create temp table dl_before as select (d.details ->> 'webhooks_failed')::int as n from ops.alert_rule_dead_letter('{}'::jsonb) d;
insert into public.webhook_delivery_queue (tenant_id, subscription_id, event_type, payload, status, last_error) values
  ('c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000005001', 'ping', '{}', 'failed', 'outcome_unknown');
select is((select (d.details ->> 'webhooks_failed')::int from ops.alert_rule_dead_letter('{}'::jsonb) d) - (select n from dl_before), 0,
  'IND L5: a reaper-failed outcome_unknown webhook row is not counted as a dead letter');
insert into public.webhook_delivery_queue (tenant_id, subscription_id, event_type, payload, status, last_error) values
  ('c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000005001', 'ping', '{}', 'failed', 'http_503');
select is((select (d.details ->> 'webhooks_failed')::int from ops.alert_rule_dead_letter('{}'::jsonb) d) - (select n from dl_before), 1,
  'IND L5: a webhook row failed for good is still counted');
select ok((select d.firing from ops.alert_rule_dead_letter('{}'::jsonb) d), 'IND L5 control: the rule fires on the real failure');

-- backup_runner_stale / runner_stale: with the runner configured, only scheduler (pg_cron) passes count.
delete from vault.secrets where name = 'jobs_runner_url';
select vault.create_secret('http://127.0.0.1:9/api/jobs/run', 'jobs_runner_url');
delete from ops.job_runner_runs;
insert into ops.job_runner_runs (worker, source, started_at, finished_at, ok) values ('c140', 'manual', now() - interval '1 minute', now(), true);
select is(ops.backup_runner_stale(), true, 'backup_runner_stale: a recent manual ok pass does not clear the dead-man (pg_cron passes only)');
insert into ops.job_runner_runs (worker, source, started_at, finished_at, ok) values ('c140', 'pg_cron', now() - interval '2 minutes', now() - interval '1 minute', true);
select is(ops.backup_runner_stale(), false, 'backup_runner_stale control: a recent pg_cron ok pass clears it');
-- cleanup keeps the newest ok pg_cron pass as well as the newest ok pass of any source.
delete from ops.job_runner_runs;
insert into ops.job_runner_runs (worker, source, started_at, finished_at, ok) values
  ('c140', 'pg_cron', now() - interval '20 days', now() - interval '20 days', true),
  ('c140', 'pg_cron', now() - interval '21 days', now() - interval '21 days', true),
  ('c140', 'manual', now() - interval '15 days', now() - interval '15 days', true);
select lives_ok($$select ops.cleanup()$$, 'ops.cleanup runs');
select is((select string_agg(source || ':' || extract(day from now() - started_at)::int, ',' order by started_at) from ops.job_runner_runs),
  'pg_cron:20,manual:15', 'cleanup keeps the newest ok pg_cron pass and the newest ok pass of any source; older passes go');
select isnt((select d.details ->> 'last_ok_at' from ops.alert_rule_runner_stale('{}'::jsonb) d), null,
  'runner_stale: last_ok_at stays set after cleanup (04-07b cosmetic null)');
select is((select d.firing from ops.alert_rule_runner_stale('{}'::jsonb) d), true, 'runner_stale control: a 20-day-old pass still fires the rule');

-- replay_job resets deferrals with attempts.
insert into ops.jobs (id, kind, status, attempts, deferrals, finished_at, last_error, dedupe_key) values
  ('c1400000-0000-4000-8000-000000006001', 'drill.noop', 'dead', 5, 20, now(), 'synthetic', 'c140-replay-deferrals');
select lives_ok($$select ops.replay_job('c1400000-0000-4000-8000-000000006001')$$, 'replay_job replays a dead job');
select is((select status || ':' || attempts || ':' || deferrals from ops.jobs where id = 'c1400000-0000-4000-8000-000000006001'),
  'pending:0:0', 'replay_job: pending with attempts and deferrals both reset');

-- 3. S-3 record_vitals + the revoke ------------------------------------------------------------------------------------
select is((select prosecdef::text || ':' || (proconfig @> array['search_path=""'])::text from pg_proc
            where oid = to_regprocedure('public.record_vitals(uuid,uuid,jsonb)')), 'true:true',
  'record_vitals: SECURITY DEFINER with an empty search_path');
select is((select string_agg(r, ',' order by r) from unnest(array['anon', 'authenticated', 'service_role']) r
            where case when to_regprocedure('public.record_vitals(uuid,uuid,jsonb)') is null then false
                  else has_function_privilege(r, to_regprocedure('public.record_vitals(uuid,uuid,jsonb)'), 'execute') end), 'authenticated',
  'record_vitals: EXECUTE for authenticated only');
select is(has_column_privilege('authenticated', 'public.clinical_notes', 'vitals', 'UPDATE'), false,
  'S-3: authenticated no longer holds UPDATE (vitals) on clinical_notes');
select is((select count(*)::int from information_schema.column_privileges where table_schema = 'public' and table_name = 'clinical_notes'
            and grantee in ('anon', 'authenticated') and privilege_type in ('UPDATE', 'INSERT')), 0,
  'S-3: no API role holds any column write grant on clinical_notes');
select alike(pg_temp.act('authenticated', 'c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-00000000000a',
  $$update public.clinical_notes set vitals = '{"systolic": 400, "recorded_by": "c1400000-0000-4000-8000-000000000102"}'::jsonb
     where visit_id = 'c1400000-0000-4000-8000-000000002001' returning 'x'$$),
  'error:42501:%', 'S-3: the forged direct PATCH of vitals (attribution to a colleague, out of range) is refused');
select is(pg_temp.stored('c1400000-0000-4000-8000-000000002001'), '{}'::jsonb, 'S-3: nothing was stored by the refused write');

select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002001',
  '{"systolic": 124, "diastolic": 82, "recorded_by": "c1400000-0000-4000-8000-000000000102"}') like 'ok:%', true,
  'record_vitals: the nurse records BP');
select is(pg_temp.stored('c1400000-0000-4000-8000-000000002001') - 'recorded_at',
  '{"systolic": 124, "diastolic": 82, "recorded_by": "c1400000-0000-4000-8000-000000000104"}'::jsonb,
  'record_vitals: stored with the session user as recorder (a sent recorded_by is ignored)');
select ok((pg_temp.stored('c1400000-0000-4000-8000-000000002001') ->> 'recorded_at') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$',
  'record_vitals: recorded_at defaults to now as an ISO instant');
select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000102', 'c1400000-0000-4000-8000-000000002001',
  '{"pulse": 76, "systolic": null, "height": 175, "weight": 70, "recorded_at": "2030-01-01T10:00:00.000Z"}') like 'ok:%', true,
  'record_vitals: the doctor adds pulse, height and weight');
select is(pg_temp.stored('c1400000-0000-4000-8000-000000002001'),
  '{"systolic": 124, "diastolic": 82, "pulse": 76, "height": 175, "weight": 70, "bmi": 22.9, "recorded_at": "2030-01-01T10:00:00.000Z", "recorded_by": "c1400000-0000-4000-8000-000000000102"}'::jsonb,
  'record_vitals: merged into the stored reading (a null keeps the stored value), BMI from the merged weight and height, recorder the last writer');
select is((select count(*)::int from public.audit_logs where tenant_id = 'c1400000-0000-4000-8000-00000000000a'
            and action = 'vitals.record' and entity_id = 'c1400000-0000-4000-8000-000000002001'), 2,
  'record_vitals: one vitals.record audit row per write');
select is((select actor_id::text || ':' || actor_role || ':' || (metadata -> 'fields_changed')::text from public.audit_logs
            where tenant_id = 'c1400000-0000-4000-8000-00000000000a' and action = 'vitals.record' order by id desc limit 1),
  'c1400000-0000-4000-8000-000000000102:doctor:["vitals"]', 'record_vitals: the audit row names the session actor and role');
select alike(pg_temp.vitals('c1400000-0000-4000-8000-000000000105', 'c1400000-0000-4000-8000-000000002001', '{"pulse": 70}'),
  'error:42501:%', 'record_vitals: a receptionist (no vitals:edit) is refused');
select alike(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000003001', '{"pulse": 70}', 'c1400000-0000-4000-8000-00000000000b'),
  'error:P0002:VISIT_NOT_FOUND', 'record_vitals: a clinic the caller does not belong to reads as not found');
select alike(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000003001', '{"pulse": 70}'),
  'error:P0002:VISIT_NOT_FOUND', 'record_vitals: another clinic''s visit through the caller''s own clinic reads as not found');
select alike(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002003', '{"pulse": 70}'),
  'error:42501:CLINICAL_NOTES_VISIT_SIGNED', 'record_vitals: a sealed visit is refused');
select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002001', '{"systolic": 400}'),
  'error:P0001:INPUT_INVALID', 'record_vitals: an out-of-range measurement is refused');
select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002001', '{"pulse": 72.5}'),
  'error:P0001:INPUT_INVALID', 'record_vitals: a fractional pulse is refused');
select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002001', '{"systolic": 80, "diastolic": 90}'),
  'error:P0001:INPUT_INVALID', 'record_vitals: systolic not above diastolic is refused');
select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002001', '{"note": "free text"}'),
  'error:P0001:INPUT_INVALID', 'record_vitals: an unknown key is refused');
select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002001', '{"sugar_type": "after_lunch"}'),
  'error:P0001:INPUT_INVALID', 'record_vitals: an unknown sugar_type is refused');
select is(pg_temp.vitals('c1400000-0000-4000-8000-000000000104', 'c1400000-0000-4000-8000-000000002001', '[]'),
  'error:P0001:INPUT_INVALID', 'record_vitals: a non-object is refused');
select is((pg_temp.stored('c1400000-0000-4000-8000-000000002001') ->> 'pulse'), '76', 'record_vitals: the refused calls stored nothing');
select is(pg_temp.act('authenticated', null, 'c1400000-0000-4000-8000-00000000000a',
  $$select public.record_vitals('c1400000-0000-4000-8000-00000000000a', 'c1400000-0000-4000-8000-000000002001', '{"pulse": 70}')::text$$),
  'error:P0001:ACTOR_INVALID', 'record_vitals: no session is refused');

-- 4. S-4 specialty_data ------------------------------------------------------------------------------------------------
select is(pg_temp.save('{"specialty_data": {"anything": "goes"}}'), 'error:P0001:INPUT_INVALID',
  'S-4: specialty_data without a known specialty is refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "general_physician", "free": "text channel"}}'), 'error:P0001:INPUT_INVALID',
  'S-4: an unknown GP key is refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "general_physician", "systemic": {"cvs": 42}}}'), 'error:P0001:INPUT_INVALID',
  'S-4: a GP systemic text of the wrong type is refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "general_physician", "exam": {"template_id": "fever", "systems": {"cvs": {"abnormal": true, "findings": ["murmur"], "side": "Up"}}}}}'),
  'error:P0001:INPUT_INVALID', 'S-4: an exam side outside Right/Left/Bilateral is refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "dental", "odontogram": [{"tooth_number": 19, "condition_tags": ["decay"]}]}}'),
  'error:P0001:INPUT_INVALID', 'S-4: a tooth number outside FDI is refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "dental", "odontogram": [{"tooth_number": 11, "condition_tags": ["gold"]}]}}'),
  'error:P0001:INPUT_INVALID', 'S-4: an unknown dental condition tag is refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "pediatrics", "head_circumference_cm": 99}}'),
  'error:P0001:INPUT_INVALID', 'S-4: a head circumference out of range is refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "pediatrics", "immunizations_given": [1, 2]}}'),
  'error:P0001:INPUT_INVALID', 'S-4: non-text immunisations are refused');
select is(pg_temp.save('{"specialty_data": {"specialty": "obgyn"}}'), 'error:P0001:INPUT_INVALID',
  'S-4: a specialty with no stored shape is refused');
select ok(pg_temp.save('{"specialty_data": {"specialty": "general_physician", "general_exam": {"pallor": true, "edema": false}, "systemic": {"cvs": "S1 S2 heard", "rs": null}, "exam": {"template_id": "fever", "systems": {"cvs": {"abnormal": true, "findings": ["murmur"], "side": "Left", "note": null}, "rs": {"abnormal": false, "findings": []}}}}}') like 'ok:%',
  'S-4 control: a full GP shape saves');
select ok(pg_temp.save('{"specialty_data": {"specialty": "dental", "odontogram": [{"tooth_number": 11, "condition_tags": ["decay", "rct"], "notes": "synthetic"}, {"tooth_number": 85, "condition_tags": []}], "general_notes": null}}') like 'ok:%',
  'S-4 control: a dental shape saves');
select ok(pg_temp.save('{"specialty_data": {"specialty": "pediatrics", "birth_history": {"gestational_age_weeks": 38, "birth_weight_kg": 3.1, "delivery_type": "normal", "complications": null}, "head_circumference_cm": 45.5, "immunizations_given": ["BCG"]}}') like 'ok:%',
  'S-4 control: a paediatrics shape saves');
select ok(pg_temp.save('{"specialty_data": {}}') like 'ok:%' and pg_temp.save('{"specialty_data": null}') like 'ok:%',
  'S-4 control: empty and null specialty_data save');

-- 5. S-11 queue token grants ---------------------------------------------------------------------------------------
select is((select count(*)::int from information_schema.column_privileges where table_schema = 'public' and table_name = 'queue_tokens'
            and grantee in ('anon', 'authenticated') and privilege_type in ('UPDATE', 'INSERT')), 0,
  'S-11: no API role holds a column write grant on queue_tokens (called_at, completed_at, priority)');
select alike(pg_temp.act('authenticated', 'c1400000-0000-4000-8000-000000000105', 'c1400000-0000-4000-8000-00000000000a',
  $$update public.queue_tokens set called_at = now() - interval '3 hours', completed_at = now() where id = 'c1400000-0000-4000-8000-000000004001' returning 'x'$$),
  'error:42501:%', 'S-11: a member can no longer rewrite the token timestamps directly (no audit, skewed board)');

-- 6. Vault -------------------------------------------------------------------------------------------------------------
select set_eq($$select n.nspname || '.' || p.proname || ':' || p.prosecdef::text || ':' || pg_get_userbyid(p.proowner)
                 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                where p.prokind = 'f' and p.prosrc ilike '%decrypted_secrets%'
                  and n.nspname not in ('vault', 'pg_catalog', 'information_schema', 'extensions', 'pgsodium', 'pgtap')$$,
  array['ops.kick_job_runner:true:postgres', 'public.ops_ingest_error:true:postgres'],
  'vault: the only app readers of decrypted_secrets are two postgres-owned definer functions');
select is((select string_agg(r, ',' order by r) from unnest(array['anon', 'authenticated']) r
            where has_schema_privilege(r, 'vault', 'usage') or has_table_privilege(r, 'vault.decrypted_secrets', 'select')), null,
  'vault: anon and authenticated have no access');

-- 7. 000202 ----------------------------------------------------------------------------------------------------------
select hasnt_index('ops', 'jobs', 'jobs_tenant_id', '000202: the redundant single-column jobs_tenant_id index is dropped');
select is((select indexdef from pg_indexes where schemaname = 'ops' and indexname = 'jobs_tenant_last_claimed_at'),
  'CREATE INDEX jobs_tenant_last_claimed_at ON ops.jobs USING btree (tenant_id, last_claimed_at)',
  '000202: tenant_id lookups (and the tenants FK) keep jobs_tenant_last_claimed_at, which leads with tenant_id');

-- 8. SEC-14-B2-01 -----------------------------------------------------------------------------------------------------
-- Clinics B and C have no stored price and a provider subscription; the add-on (extra_branch) and the base (standard) prices get
-- provider ids. B's subscription is on the add-on plan, C's (the control) on the base plan.
insert into public.tenants (id, name) values ('c1400000-0000-4000-8000-00000000000c', 'Synthetic 14-B3 Clinic C');
update public.plan_prices pp set provider_plan_id = 'plan_T14b3Addon' from public.plans p where p.id = pp.plan_id and p.code = 'extra_branch';
update public.plan_prices pp set provider_plan_id = 'plan_T14b3Base' from public.plans p where p.id = pp.plan_id and p.code = 'standard';
update public.tenant_subscriptions set status = 'incomplete', plan_price_id = null, trial_start = null, trial_end = null,
       access_ends_at = null, trial_consumed = false, provider_subscription_id = 'sub_T14b3B'
 where tenant_id = 'c1400000-0000-4000-8000-00000000000b';
update public.tenant_subscriptions set provider_subscription_id = 'sub_T14b3C' where tenant_id = 'c1400000-0000-4000-8000-00000000000c';
create function pg_temp.snap14(p_plan text, p_sub text, p_tenant text) returns jsonb language sql as $$
  select jsonb_build_object(
    'provider', 'razorpay', 'subscription_id', p_sub, 'tenant_id', p_tenant, 'plan_id', p_plan,
    'status', 'authenticated', 'authenticated_at', null, 'start_at', '2030-01-15T04:30:00Z',
    'current_start', null, 'current_end', null, 'charge_at', '2030-01-15T04:30:00Z', 'ended_at', null,
    'paid_count', 0, 'latest_payment', null,
    'mandate', jsonb_build_object('method', 'upi', 'display', '…@okfake'),
    'fetched_at', '2030-01-01T09:50:00Z')
$$;
create function pg_temp.price_kind(p_tenant uuid) returns text language sql as $$
  select coalesce(p.kind, '-') from public.tenant_subscriptions s left join public.plan_prices pp on pp.id = s.plan_price_id
    left join public.plans p on p.id = pp.plan_id where s.tenant_id = p_tenant
$$;
select is(billing_internal.apply_provider_state('c1400000-0000-4000-8000-00000000000b',
    pg_temp.snap14('plan_T14b3Addon', 'sub_T14b3B', 'c1400000-0000-4000-8000-00000000000b'), null, '2030-01-01T09:50:00Z') ->> 'transition',
  'T1', 'SEC-14-B2-01: the sync of a subscription on an add-on plan is applied (T1)');
select is(pg_temp.price_kind('c1400000-0000-4000-8000-00000000000b'), '-',
  'SEC-14-B2-01: the clinic is not put on the add-on price (PO-21: no AI purchase through a provider sync)');
select is(billing_internal.apply_provider_state('c1400000-0000-4000-8000-00000000000c',
    pg_temp.snap14('plan_T14b3Base', 'sub_T14b3C', 'c1400000-0000-4000-8000-00000000000c'), null, '2030-01-01T09:50:00Z') ->> 'transition'
  || ':' || pg_temp.price_kind('c1400000-0000-4000-8000-00000000000c'),
  'T1:base', 'control: a base plan''s provider id still fills the missing price');

select * from finish();
rollback;
