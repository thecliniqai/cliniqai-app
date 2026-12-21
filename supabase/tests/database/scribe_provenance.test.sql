-- scribe_provenance.test.sql — V2-12B 12B-03 (migration 000166; AI_STRATEGY §4.4 Rule H1/H4; threat register "Provenance forged for another visit").
--   save_consultation_draft with p_ai_provenance: the accepted sections land in clinical_notes.ai_provenance, ai_calls.accepted is set (partial,
--   all, edited) and ai.draft.accepted is audited with the call id and modes only, in the same transaction as the draft write;
--   refused (AI_PROVENANCE_INVALID, nothing saved): a call of another visit, another user, another clinic, an old (over 2 h) or a failed call;
--   a malformed provenance is INPUT_INVALID; a signed visit is DRAFT_LOCKED (Rule H4); a stale draft_version is DRAFT_CONFLICT (unchanged);
--   a replay writes nothing more; without provenance the command is unchanged;
--   catalog: the core has no API grant, the public command EXECUTE for authenticated only, no API role can UPDATE ai_provenance;
--   consult_screen's ai_scribe part: available only with the platform switch on, entitled, consultations:edit and no objection.
-- Synthetic data only; every probe and the file roll back.
begin;
select plan(24);

-- Fixtures -----------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('5c100000-0000-4000-8000-000000000101', 'sp-owner-a@example.test'),
  ('5c100000-0000-4000-8000-000000000103', 'sp-doctor-a@example.test'),
  ('5c100000-0000-4000-8000-000000000104', 'sp-doctor2-a@example.test'),
  ('5c100000-0000-4000-8000-000000000105', 'sp-nurse-a@example.test'),
  ('5c100000-0000-4000-8000-000000000201', 'sp-owner-b@example.test'),
  ('5c100000-0000-4000-8000-000000000202', 'sp-doctor-b@example.test');
insert into public.tenants (id, name) values
  ('5c100000-0000-4000-8000-00000000000a', 'Synthetic Provenance Clinic A'),
  ('5c100000-0000-4000-8000-00000000000b', 'Synthetic Provenance Clinic B');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now() - interval '1 day', trial_end = now() + interval '13 days',
       access_ends_at = now() + interval '14 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-00000000000b');
insert into public.memberships (user_id, tenant_id, role) values
  ('5c100000-0000-4000-8000-000000000101', '5c100000-0000-4000-8000-00000000000a', 'owner'),
  ('5c100000-0000-4000-8000-000000000103', '5c100000-0000-4000-8000-00000000000a', 'doctor'),
  ('5c100000-0000-4000-8000-000000000104', '5c100000-0000-4000-8000-00000000000a', 'doctor'),
  ('5c100000-0000-4000-8000-000000000105', '5c100000-0000-4000-8000-00000000000a', 'nurse'),
  ('5c100000-0000-4000-8000-000000000201', '5c100000-0000-4000-8000-00000000000b', 'owner'),
  ('5c100000-0000-4000-8000-000000000202', '5c100000-0000-4000-8000-00000000000b', 'doctor');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('5c100000-0000-4000-8000-000000001001', '5c100000-0000-4000-8000-00000000000a', 'Synthetic Provenance Patient A', '+919000000831',
   '5c100000-0000-4000-8000-000000000101'),
  ('5c100000-0000-4000-8000-000000002001', '5c100000-0000-4000-8000-00000000000b', 'Synthetic Provenance Patient B', '+919000000832',
   '5c100000-0000-4000-8000-000000000201');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, created_by) values
  ('5c100000-0000-4000-8000-000000001002', '5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000001001',
   '5c100000-0000-4000-8000-000000000103', 'walk_in', 'in_consultation', '5c100000-0000-4000-8000-000000000101'),
  ('5c100000-0000-4000-8000-000000001003', '5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000001001',
   '5c100000-0000-4000-8000-000000000103', 'walk_in', 'in_consultation', '5c100000-0000-4000-8000-000000000101'),
  ('5c100000-0000-4000-8000-000000002002', '5c100000-0000-4000-8000-00000000000b', '5c100000-0000-4000-8000-000000002001',
   '5c100000-0000-4000-8000-000000000202', 'walk_in', 'in_consultation', '5c100000-0000-4000-8000-000000000201');
update public.platform_settings set ai_features = ai_features || '{"ai.scribe": true}'::jsonb where id;
insert into public.tenant_ai_settings (tenant_id, enabled, accepted_terms_version, accepted_by, accepted_at) values
  ('5c100000-0000-4000-8000-00000000000a', true, 'ai-terms-v1', '5c100000-0000-4000-8000-000000000101', now());
-- Calls (as postgres): c1 fresh ok for visit 1002 by the doctor; c2 for visit 1003; c3 by doctor 2; c4 three hours old; c5 failed; c6 clinic B.
insert into public.ai_calls (id, tenant_id, user_id, visit_id, feature, provider, model, region, prompt_version, status, created_at) values
  ('5c100000-0000-4000-8000-0000000000c1', '5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000000103',
   '5c100000-0000-4000-8000-000000001002', 'ai.scribe', 'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'ok', now()),
  ('5c100000-0000-4000-8000-0000000000c2', '5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000000103',
   '5c100000-0000-4000-8000-000000001003', 'ai.scribe', 'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'ok', now()),
  ('5c100000-0000-4000-8000-0000000000c3', '5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000000104',
   '5c100000-0000-4000-8000-000000001002', 'ai.scribe', 'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'ok', now()),
  ('5c100000-0000-4000-8000-0000000000c4', '5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000000103',
   '5c100000-0000-4000-8000-000000001002', 'ai.scribe', 'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'ok', now() - interval '3 hours'),
  ('5c100000-0000-4000-8000-0000000000c5', '5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000000103',
   '5c100000-0000-4000-8000-000000001002', 'ai.scribe', 'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'invalid_output', now()),
  ('5c100000-0000-4000-8000-0000000000c6', '5c100000-0000-4000-8000-00000000000b', '5c100000-0000-4000-8000-000000000202',
   '5c100000-0000-4000-8000-000000002002', 'ai.scribe', 'vertex', 'gemini-3.5-flash-lite', 'asia-south1', 'scribe-v1', 'ok', now());

-- Helpers ------------------------------------------------------------------------------------------------------------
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
    raise exception 'sp sentinel' using errcode = 'P0S13';
  exception
    when sqlstate 'P0S13' then null;
    when insufficient_privilege then v_out := 'denied:' || sqlerrm;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;
-- One save of visit 1002 at version p_version with p_prov (text JSON or null), as SQL text.
create function pg_temp.save_sql(p_visit text, p_prov text, p_version int default 0, p_req text default null) returns text language sql stable as $f$
  select format($q$ select (public.save_consultation_draft(%L, %L, %s, '{"chief_complaints": [{"symptom": "Fever for 3 days"}], "advice": ["Steam inhalation twice daily"], "clinical_notes": "O/E: throat congested"}'::jsonb, %s, %s) ->> 'ai_accepted') $q$,
                '5c100000-0000-4000-8000-00000000000a', p_visit, p_version,
                coalesce(quote_literal(p_req) || '::uuid', 'gen_random_uuid()'),
                coalesce(quote_literal(p_prov) || '::jsonb', 'null'))
$f$;
create function pg_temp.prov(p_call text, p_sections text, p_all boolean default null) returns text language sql immutable as $f$
  select '{"ai_call_id": "5c100000-0000-4000-8000-0000000000' || p_call || '", "sections": ' || p_sections
         || case when p_all is null then '' else ', "all": ' || p_all::text end || '}'
$f$;
-- p_sql run as the doctor of clinic A inside a setup (a first save before the probed one).
create function pg_temp.as_doctor(p_sql text) returns text language sql immutable as $f$
  select 'select set_config(''request.jwt.claims'', ''{"sub": "5c100000-0000-4000-8000-000000000103", "role": "authenticated"}'', true); '
      || 'set local role authenticated; ' || p_sql || '; reset role; '
$f$;
create function pg_temp.state_sql() returns text language sql immutable as $f$
  select $q$ select coalesce((select ai_provenance::text from public.clinical_notes where visit_id = '5c100000-0000-4000-8000-000000001002'), 'null')
              || '|' || (select accepted from public.ai_calls where id = '5c100000-0000-4000-8000-0000000000c1')
              || '|' || (select count(*) from public.audit_logs where action = 'ai.draft.accepted' and entity_id = '5c100000-0000-4000-8000-000000001002')::text
              || '|' || coalesce((select chief_complaints::text from public.clinical_notes where visit_id = '5c100000-0000-4000-8000-000000001002'), 'null') $q$
$f$;

-- 1. Accepted provenance -----------------------------------------------------------------------------------------------------------
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}'))),
  'partial', 'accepting complaints as-is: the result says partial');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}')), null, pg_temp.state_sql()),
  '{"5c100000-0000-4000-8000-0000000000c1": {"complaints": "as_is"}}|partial|1|[{"symptom": "Fever for 3 days"}]',
  'the draft row carries the provenance, the call is partial, one audit row, and the draft itself was written');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}')), null,
  $$ select (select string_agg(k, ',' order by k) from jsonb_object_keys(metadata) k) || '|' || actor_role
       from public.audit_logs where action = 'ai.draft.accepted' and entity_id = '5c100000-0000-4000-8000-000000001002' $$),
  'accepted,ai_call_id,sections|doctor', 'the audit row''s metadata is the call id and the modes only (no text)');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is", "examination": "as_is", "advice": "as_is"}', true))),
  'all', 'Accept all, every section as-is: all');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is", "examination": "edited"}', true))),
  'edited', 'an edited examination makes the call edited (even with Accept all)');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"advice": "as_is"}'), 2),
  pg_temp.as_doctor(pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}'))),
  $$ select ai_provenance::text from public.clinical_notes where visit_id = '5c100000-0000-4000-8000-000000001002' $$),
  '{"5c100000-0000-4000-8000-0000000000c1": {"advice": "as_is", "complaints": "as_is"}}', 'a second accept of the same call merges its sections');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}'), 0, '5c100000-0000-4000-8000-00000000aaaa'),
  pg_temp.as_doctor(pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}'), 0, '5c100000-0000-4000-8000-00000000aaaa')),
  $$ select count(*)::text from public.audit_logs where action = 'ai.draft.accepted' and entity_id = '5c100000-0000-4000-8000-000000001002' $$),
  '1', 'a replay (same client_request_id) writes no second audit row');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', null), null, pg_temp.state_sql()),
  'null|none|0|[{"symptom": "Fever for 3 days"}]', 'without provenance the save is unchanged: no provenance, no acceptance, no AI audit row');

select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is", "examination": "as_is", "advice": "as_is"}'))),
  'all', '000169 (review 6): three sections as-is make the call all without the Accept-all flag');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  replace(pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"advice": "as_is"}')), ', "advice": ["Steam inhalation twice daily"]', '')),
  'error:P0001:INPUT_INVALID', '000169 (review 5): a section is claimed only with its field in the same patch (advice without advice)');

-- 2. Forged or stale provenance (nothing is saved) ------------------------------------------------------------------------------------
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c2', '{"complaints": "as_is"}'))),
  'error:P0001:AI_PROVENANCE_INVALID', 'a call of another visit is refused');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  $$ select coalesce((select chief_complaints::text from public.clinical_notes where visit_id = '5c100000-0000-4000-8000-000000001002'), 'x') $$,
  null, null), '[]', 'control: the draft row starts empty');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c3', '{"complaints": "as_is"}'))),
  'error:P0001:AI_PROVENANCE_INVALID', 'a call of another user (another doctor of the clinic) is refused');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c6', '{"complaints": "as_is"}'))),
  'error:P0001:AI_PROVENANCE_INVALID', 'a call of another clinic is refused');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c4', '{"complaints": "as_is"}'))),
  'error:P0001:AI_PROVENANCE_INVALID', 'a call older than 2 hours is refused');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c5', '{"complaints": "as_is"}'))),
  'error:P0001:AI_PROVENANCE_INVALID', 'a failed call (no draft) is refused');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"diagnosis": "as_is"}'))),
  'error:P0001:INPUT_INVALID', 'an unknown section is INPUT_INVALID');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', '{"ai_call_id": "5c100000-0000-4000-8000-0000000000c1", "sections": {"complaints": "as_is"}, "text": "x"}')),
  'error:P0001:INPUT_INVALID', 'an unknown provenance key (e.g. text) is INPUT_INVALID');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}'), 7)),
  'error:P0001:DRAFT_CONFLICT', 'a stale draft_version is still DRAFT_CONFLICT (the 000116 stale-write rule)');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  pg_temp.save_sql('5c100000-0000-4000-8000-000000001002', pg_temp.prov('c1', '{"complaints": "as_is"}')),
  $$ set local session_replication_role = replica;
     update public.visits set status = 'completed', signed_at = now(), signed_by = '5c100000-0000-4000-8000-000000000103'
      where id = '5c100000-0000-4000-8000-000000001002';
     set local session_replication_role = origin $$),
  'error:P0001:DRAFT_LOCKED', 'Rule H4: a signed visit takes no AI provenance (DRAFT_LOCKED)');

-- 3. Catalog ----------------------------------------------------------------------------------------------------------------------
select is((select has_function_privilege('authenticated', 'private.save_consultation_draft_core(uuid, uuid, integer, jsonb, uuid)', 'EXECUTE')::text || ','
         || has_function_privilege('service_role', 'private.save_consultation_draft_core(uuid, uuid, integer, jsonb, uuid)', 'EXECUTE')::text),
  'false,false', 'the moved core has no API grant');
select is((select has_column_privilege('authenticated', 'public.clinical_notes', 'ai_provenance', 'UPDATE')::text), 'false',
  'no API role can write clinical_notes.ai_provenance directly');

-- 4. consult_screen's ai_scribe part ---------------------------------------------------------------------------------------------------
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  $$ select (public.consult_screen('5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000001002') -> 'ai_scribe')::text $$),
  '{"objected": false, "opted_in": true, "available": true}', 'entitled, switched on, opted in, not objected: available');
select is(pg_temp.val_as('5c100000-0000-4000-8000-000000000103',
  $$ select (public.consult_screen('5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000001002') -> 'ai_scribe' ->> 'available') $$,
  $$ update public.platform_settings set ai_features = ai_features || '{"ai.scribe": false}'::jsonb where id;
     update public.patients set ai_processing_objected = true where id = '5c100000-0000-4000-8000-000000001001' $$)
  || '/' || pg_temp.val_as('5c100000-0000-4000-8000-000000000105',
  $$ select (public.consult_screen('5c100000-0000-4000-8000-00000000000a', '5c100000-0000-4000-8000-000000001002') -> 'ai_scribe' ->> 'available') $$),
  'false/false', 'killed and objected: no entry point; a nurse (no consultations:edit): no entry point');

select * from finish();
rollback;
