-- ai_calls.test.sql — V2-12B 12B-01 (migration 000165; AI_STRATEGY §4.7; threat register "PHI in the provider body", "Cost abuse").
--   shape: ai_calls has no text, json or unbounded column (metadata only: every varchar is at most 64 characters);
--   grants: authenticated SELECT only (no DML), anon nothing; RLS: the owner of the active clinic reads its rows, a doctor of the same clinic and
--   the owner of another clinic read none;
--   ai_record_call: the caller's own reservation for the same visit and feature only (another clinic's: not found; another visit:
--   AI_RESERVATION_VISIT_MISMATCH; another user's: not found); ok commits exactly one unit and writes one row, provider/region fixed
--   (vertex, asia-south1); a failure status releases with no unit; an expired reservation raises AI_RESERVATION_EXPIRED and writes nothing;
--   a nurse is refused (AI_FORBIDDEN); anon cannot execute it;
--   housekeeping (V2-13: the retention rules ai_reservations_expired and ai_calls_90d replace ops.ai_housekeeping): reservations
--   expired over a minute ago are deleted and rows older than 90 days rolled into ops.ai_usage_platform_monthly (no tenant or user
--   column) and deleted, only through private.retention_execute of an approved rule; a second pass changes nothing.
-- Synthetic data only; every probe and the file roll back.
begin;
select plan(26);

-- Fixtures -----------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('ac100000-0000-4000-8000-000000000101', 'ac1-owner-a@example.test'),
  ('ac100000-0000-4000-8000-000000000103', 'ac1-doctor-a@example.test'),
  ('ac100000-0000-4000-8000-000000000104', 'ac1-nurse-a@example.test'),
  ('ac100000-0000-4000-8000-000000000105', 'ac1-doctor2-a@example.test'),
  ('ac100000-0000-4000-8000-000000000201', 'ac1-owner-b@example.test'),
  ('ac100000-0000-4000-8000-000000000202', 'ac1-doctor-b@example.test');
insert into public.tenants (id, name) values
  ('ac100000-0000-4000-8000-00000000000a', 'Synthetic Calls Clinic A'),
  ('ac100000-0000-4000-8000-00000000000b', 'Synthetic Calls Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now() - interval '1 day', trial_end = now() + interval '13 days',
       access_ends_at = now() + interval '14 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('ac100000-0000-4000-8000-00000000000a', 'ac100000-0000-4000-8000-00000000000b');
insert into public.memberships (user_id, tenant_id, role) values
  ('ac100000-0000-4000-8000-000000000101', 'ac100000-0000-4000-8000-00000000000a', 'owner'),
  ('ac100000-0000-4000-8000-000000000103', 'ac100000-0000-4000-8000-00000000000a', 'doctor'),
  ('ac100000-0000-4000-8000-000000000104', 'ac100000-0000-4000-8000-00000000000a', 'nurse'),
  ('ac100000-0000-4000-8000-000000000105', 'ac100000-0000-4000-8000-00000000000a', 'doctor'),
  ('ac100000-0000-4000-8000-000000000201', 'ac100000-0000-4000-8000-00000000000b', 'owner'),
  ('ac100000-0000-4000-8000-000000000202', 'ac100000-0000-4000-8000-00000000000b', 'doctor');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('ac100000-0000-4000-8000-000000001001', 'ac100000-0000-4000-8000-00000000000a', 'Synthetic Calls Patient A', '+919000000821',
   'ac100000-0000-4000-8000-000000000101'),
  ('ac100000-0000-4000-8000-000000002001', 'ac100000-0000-4000-8000-00000000000b', 'Synthetic Calls Patient B', '+919000000822',
   'ac100000-0000-4000-8000-000000000201');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by) values
  ('ac100000-0000-4000-8000-000000001002', 'ac100000-0000-4000-8000-00000000000a', 'ac100000-0000-4000-8000-000000001001',
   'ac100000-0000-4000-8000-000000000103', 'walk_in', 'in_consultation', 'ac100000-0000-4000-8000-000000000101'),
  ('ac100000-0000-4000-8000-000000001003', 'ac100000-0000-4000-8000-00000000000a', 'ac100000-0000-4000-8000-000000001001',
   'ac100000-0000-4000-8000-000000000103', 'walk_in', 'in_consultation', 'ac100000-0000-4000-8000-000000000101'),
  ('ac100000-0000-4000-8000-000000002002', 'ac100000-0000-4000-8000-00000000000b', 'ac100000-0000-4000-8000-000000002001',
   'ac100000-0000-4000-8000-000000000202', 'walk_in', 'in_consultation', 'ac100000-0000-4000-8000-000000000201');
update public.platform_settings set ai_features = ai_features || '{"ai.scribe": true}'::jsonb where id;
insert into public.tenant_ai_settings (tenant_id, enabled, accepted_terms_version, accepted_by, accepted_at) values
  ('ac100000-0000-4000-8000-00000000000a', true, 'ai-terms-v1', 'ac100000-0000-4000-8000-000000000101', now()),
  ('ac100000-0000-4000-8000-00000000000b', true, 'ai-terms-v1', 'ac100000-0000-4000-8000-000000000201', now());
-- Rows of both clinics (as postgres) for the read checks.
insert into public.ai_calls (tenant_id, user_id, visit_id, feature, provider, model, region, prompt_version, status) values
  ('ac100000-0000-4000-8000-00000000000a', 'ac100000-0000-4000-8000-000000000103', 'ac100000-0000-4000-8000-000000001002', 'ai.scribe',
   'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'ok'),
  ('ac100000-0000-4000-8000-00000000000b', 'ac100000-0000-4000-8000-000000000202', 'ac100000-0000-4000-8000-000000002002', 'ai.scribe',
   'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'ok');

-- Helpers ------------------------------------------------------------------------------------------------------------
-- The single value p_sql returns as p_user (anon when null), after p_setup as postgres; with p_probe, the value p_probe returns as postgres
-- afterwards (same subtransaction). 'denied:<msg>' / 'error:<sqlstate>:<msg>'. Always rolled back.
create function pg_temp.val_as(p_user uuid, p_sql text, p_setup text default null, p_probe text default null) returns text
language plpgsql as $f$
declare
  v_out text;
begin
  begin
    if p_setup is not null then execute p_setup; end if;
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else json_build_object('sub', p_user, 'role', 'authenticated')::text end, true);
    perform set_config('request.headers', '', true);
    if p_user is null then set local role anon; else set local role authenticated; end if;
    execute p_sql into v_out;
    if p_probe is not null then
      reset role;
      execute p_probe into v_out;
    end if;
    raise exception 'ac1 sentinel' using errcode = 'P0S12';
  exception
    when sqlstate 'P0S12' then null;
    when insufficient_privilege then v_out := 'denied:' || sqlerrm;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;
-- A reservation of clinic A for visit 1002 by the doctor (live, or expired an hour ago).
create function pg_temp.reservation(p_id text, p_live boolean) returns text language sql stable as $f$
  select 'insert into public.ai_quota_reservations (id, tenant_id, feature, period, created_at, expires_at, created_by, visit_id) values ('
      || quote_literal(p_id) || ', ''ac100000-0000-4000-8000-00000000000a'', ''ai.scribe'', private.ai_period(''ac100000-0000-4000-8000-00000000000a'', now()), '
      || case when p_live then 'now(), now() + interval ''60 seconds''' else 'now() - interval ''2 hours'', now() - interval ''1 hour''' end
      || ', ''ac100000-0000-4000-8000-000000000103'', ''ac100000-0000-4000-8000-000000001002''); '
$f$;
create function pg_temp.record_sql(p_id text, p_visit text, p_status text) returns text language sql stable as $f$
  select format($q$ select public.ai_record_call(%L, %L, 'ai.scribe', 'gemini-3.5-flash-lite', 'scribe-v1', %L, null, 400, 90, 1200, 0, 1)::text $q$,
                p_id, p_visit, p_status)
$f$;
create function pg_temp.units_a() returns text language sql stable as $f$
  select $q$ select coalesce((select units from public.ai_usage_monthly where tenant_id = 'ac100000-0000-4000-8000-00000000000a' and feature = 'ai.scribe'), 0)::text
             || '/' || (select count(*) from public.ai_quota_reservations where tenant_id = 'ac100000-0000-4000-8000-00000000000a')::text
             || '/' || (select count(*) from public.ai_calls where tenant_id = 'ac100000-0000-4000-8000-00000000000a')::text $q$
$f$;

-- 1. Shape -------------------------------------------------------------------------------------------------------------------
select is((select count(*)::int from information_schema.columns
            where table_schema = 'public' and table_name = 'ai_calls'
              and (data_type in ('text', 'json', 'jsonb', 'bytea', 'ARRAY', 'USER-DEFINED')
                   or (data_type = 'character varying' and (character_maximum_length is null or character_maximum_length > 64)))),
          0, 'ai_calls has no text, json, array or unbounded column (metadata only, AI §4.7)');
select is((select count(*)::int from information_schema.columns
            where table_schema = 'ops' and table_name = 'ai_usage_platform_monthly' and column_name in ('tenant_id', 'user_id', 'visit_id')),
          0, 'the platform aggregate has no tenant, user or visit column');

-- 2. Grants and RLS ------------------------------------------------------------------------------------------------------------
select table_privs_are('public', 'ai_calls', 'authenticated', array['SELECT'], 'authenticated may only SELECT ai_calls');
select table_privs_are('public', 'ai_calls', 'anon', array[]::text[], 'anon has no privilege on ai_calls');
select table_privs_are('ops', 'ai_usage_platform_monthly', 'authenticated', array[]::text[], 'no API role reads the platform aggregate');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000101', $$ select count(*)::text from public.ai_calls $$), '1',
  'the owner of clinic A reads its one row');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103', $$ select count(*)::text from public.ai_calls $$), '0',
  'a doctor of clinic A reads no row (owner only)');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000201',
  $$ select count(*)::text from public.ai_calls where tenant_id = 'ac100000-0000-4000-8000-00000000000a' $$), '0',
  'the owner of clinic B reads none of clinic A''s rows');
select matches(pg_temp.val_as('ac100000-0000-4000-8000-000000000101',
  $$ insert into public.ai_calls (tenant_id, user_id, feature, provider, model, region, prompt_version, status)
     values ('ac100000-0000-4000-8000-00000000000a', 'ac100000-0000-4000-8000-000000000101', 'ai.scribe', 'vertex', 'm', 'asia-south1', 'v', 'ok') returning 'x' $$),
  '^denied:', 'even the owner cannot insert an ai_calls row (writes only through ai_record_call)');

-- 3. ai_record_call --------------------------------------------------------------------------------------------------------------
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c001', 'ac100000-0000-4000-8000-000000001002', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c001', true), pg_temp.units_a()),
  '1/0/2', 'ok: the reservation becomes exactly one unit and one row');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c002', 'ac100000-0000-4000-8000-000000001002', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c002', true),
  $$ select provider || '/' || region || '/' || status || '/' || accepted || '/' || user_id::text || '/' || visit_id::text
       from public.ai_calls where tenant_id = 'ac100000-0000-4000-8000-00000000000a' and input_tokens = 400 $$),
  'vertex/asia-south1/ok/none/ac100000-0000-4000-8000-000000000103/ac100000-0000-4000-8000-000000001002',
  'the row''s provider and region are fixed, its user is the caller and its visit the reservation''s');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c003', 'ac100000-0000-4000-8000-000000001002', 'invalid_output'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c003', true), pg_temp.units_a()),
  '0/0/2', 'a failure status releases the reservation with no unit (and records the row)');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c004', 'ac100000-0000-4000-8000-000000001002', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c004', false)),
  'error:P0001:AI_RESERVATION_EXPIRED', 'an expired reservation cannot become a unit');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c005', 'ac100000-0000-4000-8000-000000001002', 'expired'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c005', false), pg_temp.units_a()),
  '0/0/2', 'the gateway''s second call records the expired reservation and drops it, no unit');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c006', 'ac100000-0000-4000-8000-000000001003', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c006', true)),
  'error:P0001:AI_RESERVATION_VISIT_MISMATCH', 'D-7: a reservation for one visit cannot be recorded for another');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000105',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c007', 'ac100000-0000-4000-8000-000000001002', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c007', true)),
  'error:P0002:AI_RESERVATION_NOT_FOUND', 'another doctor of the same clinic cannot record the reservation');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000202',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c008', 'ac100000-0000-4000-8000-000000001002', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c008', true)),
  'error:P0002:AI_RESERVATION_NOT_FOUND', 'a doctor of another clinic cannot record it (cross-tenant)');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000104',
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c009', 'ac100000-0000-4000-8000-000000001002', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c009', true)),
  'error:P0001:AI_FORBIDDEN', 'a nurse (no consultations:edit) is refused');
select matches(pg_temp.val_as(null,
  pg_temp.record_sql('ac100000-0000-4000-8000-00000000c010', 'ac100000-0000-4000-8000-000000001002', 'ok'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c010', true)),
  '^denied:', 'anon cannot execute ai_record_call');
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  replace(pg_temp.record_sql('ac100000-0000-4000-8000-00000000c011', 'ac100000-0000-4000-8000-000000001002', 'ok'), 'scribe-v1', 'Scribe V1; drop'),
  pg_temp.reservation('ac100000-0000-4000-8000-00000000c011', true)),
  'error:P0001:INPUT_INVALID', 'a prompt version outside the closed shape is refused (no free text reaches the row)');

-- 4. ai_reserve stores the visit ---------------------------------------------------------------------------------------------------
select is(pg_temp.val_as('ac100000-0000-4000-8000-000000000103',
  $$ select public.ai_reserve('ai.scribe', 'ac100000-0000-4000-8000-000000001003', 30)::text $$, null,
  $$ select visit_id::text || '/' || created_by::text from public.ai_quota_reservations where tenant_id = 'ac100000-0000-4000-8000-00000000000a' $$),
  'ac100000-0000-4000-8000-000000001003/ac100000-0000-4000-8000-000000000103', 'ai_reserve records the gated visit and the caller');

-- 5. Housekeeping ------------------------------------------------------------------------------------------------------------------
insert into public.ai_quota_reservations (tenant_id, feature, period, created_at, expires_at, created_by, visit_id) values
  ('ac100000-0000-4000-8000-00000000000a', 'ai.scribe', '2026-01', now() - interval '1 hour', now() - interval '10 minutes',
   'ac100000-0000-4000-8000-000000000103', 'ac100000-0000-4000-8000-000000001002'),
  ('ac100000-0000-4000-8000-00000000000a', 'ai.scribe', '2026-01', now() - interval '10 seconds', now() + interval '1 minute',
   'ac100000-0000-4000-8000-000000000103', 'ac100000-0000-4000-8000-000000001002');
insert into public.ai_calls (tenant_id, user_id, visit_id, feature, provider, model, region, prompt_version, status, input_tokens, output_tokens,
                             cost_estimate_paise, created_at) values
  ('ac100000-0000-4000-8000-00000000000a', 'ac100000-0000-4000-8000-000000000103', null, 'ai.scribe', 'vertex', 'synthetic-old-model', 'asia-south1',
   'scribe-v1', 'ok', 100, 20, 3, timestamptz '2025-06-10 06:00+00'),
  ('ac100000-0000-4000-8000-00000000000b', 'ac100000-0000-4000-8000-000000000202', null, 'ai.scribe', 'vertex', 'synthetic-old-model', 'asia-south1',
   'scribe-v1', 'invalid_output', 50, 0, 1, timestamptz '2025-06-11 06:00+00');
-- Approve both rules for this transaction (postgres; the approval RPC is proven in purge_execution.test.sql).
insert into ops.retention_runs (id, rule_key, mode, source, run_day, as_of, status, finished_at)
values ('ac100000-0000-4000-8000-0000000009a1', 'ai_calls_90d', 'dry_run', 'manual', current_date, now(), 'done', now()),
       ('ac100000-0000-4000-8000-0000000009a2', 'ai_reservations_expired', 'dry_run', 'manual', current_date, now(), 'done', now());
update private.retention_rules r set mode = 'live', approved_by = 'ac100000-0000-4000-8000-000000000101', approved_at = now(),
       approved_run_id = case r.key when 'ai_calls_90d' then 'ac100000-0000-4000-8000-0000000009a1'::uuid
                                    else 'ac100000-0000-4000-8000-0000000009a2'::uuid end
 where r.key in ('ai_calls_90d', 'ai_reservations_expired');
select is((private.retention_execute('ai_reservations_expired', 'live', now(), 100) ->> 'rows')::int
          + 100 * (private.retention_execute('ai_calls_90d', 'live', now(), 100) ->> 'rows')::int, 201,
  'one pass: the reservation expired over a minute ago is deleted (the live one stays), the two 90+ day rows are rolled up');
select is((select calls::text || '/' || tokens::text || '/' || cost_paise::text from ops.ai_usage_platform_monthly
            where period = '2025-06' and model = 'synthetic-old-model'), '2/170/4', 'the aggregate holds the calls, tokens and cost of both clinics');
select is((select count(*)::int from public.ai_calls where model = 'synthetic-old-model'), 0, 'the rolled-up detail rows are gone');
select is((private.retention_execute('ai_reservations_expired', 'live', now(), 100) ->> 'rows')::int
          + (private.retention_execute('ai_calls_90d', 'live', now(), 100) ->> 'rows')::int, 0, 'a second pass changes nothing (idempotent)');
select is((select count(*)::int from cron.job where jobname = 'ai-housekeeping'), 0,
  'the ai-housekeeping schedule is gone (the retention sweep runs both rules)');

select * from finish();
rollback;
