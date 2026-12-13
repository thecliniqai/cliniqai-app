-- uat_help_support.test.sql — V2-15 plan 15-06 (000206, D-10): the /help support contact and UAT feedback link.
--   1. public.help_support(): exactly three keys; an active member gets them (NULL until set); a user with no membership and a
--      suspended member get NULL; anon cannot call it; authenticated still cannot read platform_settings directly.
--   2. platform.set_support_settings: the SQL-editor channel (p_actor) and the aal2 JWT channel both set the values, one
--      settings.support_update audit row each with before/after; an aal1 admin and a clinic owner are refused (42501).
--   3. Refusals: unknown key, non-string value, empty patch, empty reason, a malformed e-mail or phone, and a feedback link that is
--      not mailto: or https:// (javascript:, http://, data:) — in the setter and for any writer (table checks).
--   4. Shape: help_support is SECURITY DEFINER, search_path '', EXECUTE for authenticated only.
-- Synthetic data only; the file rolls back.
begin;
select plan(26);

insert into auth.users (id, email) values
  ('15060000-0000-4000-8000-000000000001', 'c1506-admin@example.test'),
  ('15060000-0000-4000-8000-000000000002', 'c1506-owner@example.test'),
  ('15060000-0000-4000-8000-000000000003', 'c1506-nurse@example.test'),
  ('15060000-0000-4000-8000-000000000004', 'c1506-loner@example.test'),
  ('15060000-0000-4000-8000-000000000005', 'c1506-suspended@example.test');
insert into public.platform_admins (user_id) values ('15060000-0000-4000-8000-000000000001');
insert into public.tenants (id, name) values ('15060000-0000-4000-8000-00000000000a', 'Synthetic 15-06 Clinic');
insert into public.memberships (user_id, tenant_id, role, full_name, status) values
  ('15060000-0000-4000-8000-000000000002', '15060000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner 1506', 'active'),
  ('15060000-0000-4000-8000-000000000003', '15060000-0000-4000-8000-00000000000a', 'nurse', 'Synthetic Nurse 1506', 'active'),
  ('15060000-0000-4000-8000-000000000005', '15060000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Suspended 1506', 'suspended');
-- Start from a known state (the local stack may carry values from an earlier manual run; rolled back).
update public.platform_settings set support_email = null, support_phone = null, uat_feedback_url = null where id;

-- Runs p_sql as `authenticated` with the given claims; answers the text result, 'ok' for no value, or 'error:<state>:<message>'.
create function pg_temp.as_user(p_sub text, p_aal text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_sub, 'role', 'authenticated', 'aal', p_aal)::text, true);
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
create function pg_temp.as_anon(p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims', '{"role": "anon"}', true);
    set local role anon;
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
-- The SQL-editor channel: as postgres with p_actor.
create function pg_temp.sql_set(p_patch text, p_reason text) returns text language plpgsql as $f$
begin
  return platform.set_support_settings(p_patch::jsonb, p_reason, '15060000-0000-4000-8000-000000000001')::text;
exception when others then
  return 'error:' || sqlstate || ':' || sqlerrm;
end;
$f$;

-- 1. The reader before anything is set ---------------------------------------------------------------------------------------------
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000003', 'aal1', $$select public.help_support()::text$$),
  '{"support_email": null, "support_phone": null, "uat_feedback_url": null}',
  'an active member (nurse, aal1) gets exactly the three keys, NULL until the platform sets them');

-- 2. The setter: SQL-editor channel -------------------------------------------------------------------------------------------------
select is(pg_temp.sql_set('{"support_email": " Support@Example.TEST ", "support_phone": "+919000001506", "uat_feedback_url": "mailto:feedback@example.test?subject=UAT"}', 'UAT start'),
  '{"support_email": "support@example.test", "support_phone": "+919000001506", "uat_feedback_url": "mailto:feedback@example.test?subject=UAT"}',
  'set_support_settings (SQL editor, p_actor) stores the three values (e-mail trimmed and lower-cased)');
select is((select channel || ':' || (payload ->> 'reason') || ':' || (payload -> 'keys')::text || ':' || coalesce(payload #>> '{before,support_email}', 'null')
                  || ':' || (payload #>> '{after,support_email}')
             from public.platform_audit_log where action = 'settings.support_update' order by occurred_at desc limit 1),
  'sql:UAT start:["support_email", "support_phone", "uat_feedback_url"]:null:support@example.test',
  'one settings.support_update audit row: channel sql, reason, keys, before and after');

-- 3. The reader after the set --------------------------------------------------------------------------------------------------------
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000002', 'aal1', $$select public.help_support() ->> 'uat_feedback_url'$$),
  'mailto:feedback@example.test?subject=UAT', 'an active owner reads the feedback link');
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000003', 'aal1', $$select public.help_support() ->> 'support_phone'$$),
  '+919000001506', 'an active nurse reads the support phone');
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000004', 'aal1', $$select public.help_support()::text$$),
  'ok', 'a signed-in user with no clinic membership gets NULL');
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000005', 'aal1', $$select public.help_support()::text$$),
  'ok', 'a suspended member (no active membership) gets NULL');
select is(pg_temp.as_anon($$select public.help_support()::text$$) like 'error:42501:%', true, 'anon cannot call help_support');
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000002', 'aal2', $$select support_email from public.platform_settings$$) like 'error:42501:%',
  true, 'authenticated still has no direct read of platform_settings');
select is((select array_agg(k order by k)::text from jsonb_object_keys(
             pg_temp.as_user('15060000-0000-4000-8000-000000000002', 'aal1', $$select public.help_support()::text$$)::jsonb) k),
  '{support_email,support_phone,uat_feedback_url}', 'help_support answers only those three keys (no other setting)');

-- 4. The setter: JWT channel and the actor rule ---------------------------------------------------------------------------------------
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000001', 'aal2',
            $$select platform.set_support_settings('{"uat_feedback_url": "https://wa.me/919000001506"}', 'switch to WhatsApp') ->> 'uat_feedback_url'$$),
  'https://wa.me/919000001506', 'an aal2 platform admin sets the feedback link through the JWT channel');
select is((select channel || ':' || (payload #>> '{before,uat_feedback_url}') || ':' || (payload #>> '{after,uat_feedback_url}')
             from public.platform_audit_log where action = 'settings.support_update' and channel = 'ui'),
  'ui:mailto:feedback@example.test?subject=UAT:https://wa.me/919000001506', 'audit row: channel ui, before and after of the changed key only');
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000001', 'aal1',
            $$select platform.set_support_settings('{"support_phone": null}', 'x')::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'an aal1 platform admin is refused');
select is(pg_temp.as_user('15060000-0000-4000-8000-000000000002', 'aal2',
            $$select platform.set_support_settings('{"support_phone": null}', 'x', '15060000-0000-4000-8000-000000000001')::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a clinic owner naming a real admin as p_actor is refused');
select is(pg_temp.as_anon($$select platform.set_support_settings('{"support_phone": null}', 'x')::text$$) like 'error:42501:%',
  true, 'anon cannot call the setter');

-- 5. Refusals (closed keys, types, formats) -------------------------------------------------------------------------------------------
select is(pg_temp.sql_set('{"public_signup_open": true}', 'x'), 'error:P0001:SETTING_UNKNOWN', 'another setting is refused (closed key list)');
select is(pg_temp.sql_set('{"support_phone": 919000001506}', 'x'), 'error:P0001:INPUT_INVALID', 'a non-string value is refused');
select is(pg_temp.sql_set('{}', 'x'), 'error:P0001:INPUT_INVALID', 'an empty patch is refused');
select is(pg_temp.sql_set('{"support_phone": null}', ' '), 'error:P0001:INPUT_INVALID', 'an empty reason is refused');
select is(pg_temp.sql_set('{"support_email": "not-an-email"}', 'x') || '|' || pg_temp.sql_set('{"support_phone": "09000001506"}', 'x'),
  'error:P0001:INPUT_INVALID|error:P0001:INPUT_INVALID', 'a malformed e-mail and a non-E.164 phone are refused');
select is(pg_temp.sql_set('{"uat_feedback_url": "javascript:alert(1)"}', 'x'), 'error:P0001:INPUT_INVALID', 'a javascript: feedback link is refused');
select is(pg_temp.sql_set('{"uat_feedback_url": "http://example.test/form"}', 'x') || '|' ||
          pg_temp.sql_set('{"uat_feedback_url": "data:text/html,<b>x</b>"}', 'x') || '|' ||
          pg_temp.sql_set('{"uat_feedback_url": "https://example.test/\"><script>"}', 'x'),
  'error:P0001:INPUT_INVALID|error:P0001:INPUT_INVALID|error:P0001:INPUT_INVALID', 'http:, data: and markup in an https link are refused');
select throws_ok($$update public.platform_settings set uat_feedback_url = 'javascript:alert(1)' where id$$, '23514', null,
  'the table check refuses a javascript: link for any writer (not only the setter)');
select is((select uat_feedback_url || ':' || support_phone from public.platform_settings where id),
  'https://wa.me/919000001506:+919000001506', 'refused calls changed nothing');
select is(pg_temp.sql_set('{"support_phone": null}', 'clear phone'), '{"support_email": "support@example.test", "support_phone": null, "uat_feedback_url": "https://wa.me/919000001506"}',
  'null clears a value');

-- 6. Shape -------------------------------------------------------------------------------------------------------------------------------
select is((select p.prosecdef::text || ':' || coalesce('search_path=""' = any(p.proconfig), false) || ':' ||
                  coalesce((select string_agg(case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end, ',' order by 1)
                              from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                             where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner), '')
             from pg_proc p where p.oid = 'public.help_support()'::regprocedure),
  'true:true:authenticated', 'help_support: SECURITY DEFINER, search_path '''', EXECUTE for authenticated only');

select * from finish();
rollback;
