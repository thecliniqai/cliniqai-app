-- session_liveness_14.test.sql — V2-14 lane B3, migration 000201 section 6 (routed from lane B5).
--
-- 1. SEC-14-019 (14-PLAN D-9): every sensitive definer command refuses a JWT whose session_id names no live auth.sessions row
--    ("sign out everywhere" ended it; the access token is still valid): the D-9 commands without a recent-auth step answer
--    SESSION_REVOKED (42501) before anything else; the recent-auth commands fail recent authentication (private.recent_auth_ok now
--    checks liveness at both levels); the two RLS write paths (api_keys revoke, webhook_subscriptions delete) match 0 rows.
--    Controls: the same calls with the live session are not refused for liveness.
-- 2. SEC-14-021 (AUTH §4.4): resend_invitation allows 3 resends of one invitation and refuses the 4th (RATE_LIMITED).
-- Synthetic data only; the file rolls back.
begin;
select plan(22);

insert into auth.users (id, email) values
  ('c1410000-0000-4000-8000-000000000101', 'c141-owner-a@example.test');
insert into public.tenants (id, name) values ('c1410000-0000-4000-8000-00000000000a', 'Synthetic 14-B3 Liveness Clinic');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id = 'c1410000-0000-4000-8000-00000000000a';
insert into public.memberships (user_id, tenant_id, role) values
  ('c1410000-0000-4000-8000-000000000101', 'c1410000-0000-4000-8000-00000000000a', 'owner');
-- The owner's live session; 'c141...dead' is the session sign-out-everywhere deleted (no row).
insert into auth.sessions (id, user_id, created_at, updated_at, aal) values
  ('c1410000-0000-4000-8000-00000000a001', 'c1410000-0000-4000-8000-000000000101', now(), now(), 'aal1');
insert into public.webhook_subscriptions (id, tenant_id, endpoint_url, event_types, signing_secret) values
  ('c1410000-0000-4000-8000-000000005001', 'c1410000-0000-4000-8000-00000000000a', 'https://hooks.example.test/c141', array['ping'], 'synthetic-secret-c141');

-- Runs one statement as the owner with the given session id and a fresh password amr; 'ok:<result>' or 'error:<sqlstate>:<message>'.
create function pg_temp.as_owner(p_session uuid, p_sql text) returns text language plpgsql as $f$
declare
  v_res text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', 'c1410000-0000-4000-8000-000000000101', 'role', 'authenticated',
      'aal', 'aal1', 'session_id', p_session,
      'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'c1410000-0000-4000-8000-00000000000a')::text, true);
    execute 'set local role authenticated';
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
create function pg_temp.dead(p_sql text) returns text language sql as $f$
  select pg_temp.as_owner('c1410000-0000-4000-8000-00000000dead', p_sql)
$f$;
create function pg_temp.live(p_sql text) returns text language sql as $f$
  select pg_temp.as_owner('c1410000-0000-4000-8000-00000000a001', p_sql)
$f$;

-- 1a. The D-9 commands with no recent-auth step: SESSION_REVOKED first, whatever the arguments.
select is(
  (select string_agg(c.n || '=' || pg_temp.dead(c.q), ',' order by c.n)
     from (values
       ('invite_staff', $$select public.invite_staff('c1410000-0000-4000-8000-00000000000a', 'c141-new@example.test', array['nurse'])::text$$),
       ('resend_invitation', $$select public.resend_invitation('c1410000-0000-4000-8000-00000000f001')::text$$),
       ('revoke_invitation', $$select public.revoke_invitation('c1410000-0000-4000-8000-00000000f001')::text$$),
       ('set_member_roles', $$select public.set_member_roles('c1410000-0000-4000-8000-00000000000a', 'c1410000-0000-4000-8000-000000000101', array['owner'], array['owner'], gen_random_uuid())::text$$),
       ('cancel_clinic_deletion', $$select public.cancel_clinic_deletion()::text$$),
       ('request_tenant_export', $$select public.request_tenant_export()::text$$),
       ('tenant_export_download', $$select public.tenant_export_download('c1410000-0000-4000-8000-00000000e001', 'manifest')::text$$),
       ('retention_settings_set', $$select public.retention_settings_set('c1410000-0000-4000-8000-00000000000a', 7, gen_random_uuid())::text$$),
       ('privacy_request_decide', $$select public.privacy_request_decide('c1410000-0000-4000-8000-00000000000a', 'c1410000-0000-4000-8000-00000000e002', 'reject', 'synthetic', gen_random_uuid())::text$$),
       ('patient_restriction_lift', $$select public.patient_restriction_lift('c1410000-0000-4000-8000-00000000000a', 'c1410000-0000-4000-8000-00000000e003', 'synthetic', gen_random_uuid())::text$$),
       ('save_billing_profile', $$select public.save_billing_profile('c1410000-0000-4000-8000-00000000000a', 'Synthetic', null, null, null, null, false, false, null)::text$$),
       ('cancel_invoice', $$select public.cancel_invoice('c1410000-0000-4000-8000-00000000000a', 'c1410000-0000-4000-8000-00000000e004', 'other', gen_random_uuid(), 1)::text$$),
       ('refund_payment', $$select public.refund_payment('c1410000-0000-4000-8000-00000000000a', 'c1410000-0000-4000-8000-00000000e005', 1, 'other', '', gen_random_uuid(), 1)::text$$),
       ('void_invoice', $$select public.void_invoice('c1410000-0000-4000-8000-00000000000a', 'c1410000-0000-4000-8000-00000000e004', 'other', '', gen_random_uuid(), 1)::text$$)
     ) c(n, q)),
  'cancel_clinic_deletion=error:42501:SESSION_REVOKED,cancel_invoice=error:42501:SESSION_REVOKED,invite_staff=error:42501:SESSION_REVOKED,'
  'patient_restriction_lift=error:42501:SESSION_REVOKED,privacy_request_decide=error:42501:SESSION_REVOKED,refund_payment=error:42501:SESSION_REVOKED,'
  'request_tenant_export=error:42501:SESSION_REVOKED,resend_invitation=error:42501:SESSION_REVOKED,retention_settings_set=error:42501:SESSION_REVOKED,'
  'revoke_invitation=error:42501:SESSION_REVOKED,save_billing_profile=error:42501:SESSION_REVOKED,set_member_roles=error:42501:SESSION_REVOKED,'
  'tenant_export_download=error:42501:SESSION_REVOKED,void_invoice=error:42501:SESSION_REVOKED',
  'D-9: each of the 14 sensitive commands without a recent-auth step refuses the ended session (SESSION_REVOKED)');
select is(pg_temp.dead($$select public.retention_settings_set('c1410000-0000-4000-8000-00000000000a', 7, gen_random_uuid())::text$$),
  'error:42501:SESSION_REVOKED', 'D-9: retention_settings_set refuses the ended session');
select unalike(pg_temp.live($$select public.retention_settings_set('c1410000-0000-4000-8000-00000000000a', 7, gen_random_uuid())::text$$),
  '%SESSION_REVOKED%', 'control: retention_settings_set with the live session is not refused for liveness');
select unalike(pg_temp.live($$select public.request_tenant_export()::text$$), '%SESSION_REVOKED%',
  'control: request_tenant_export with the live session is not refused for liveness');
select unalike(pg_temp.live($$select public.save_billing_profile('c1410000-0000-4000-8000-00000000000a', 'Synthetic', null, null, null, null, false, false, null)::text$$),
  '%SESSION_REVOKED%', 'control: save_billing_profile with the live session is not refused for liveness');

-- 1b. private.recent_auth_ok asks liveness at both levels (B5's nine: api_key_create, api_v1_set_enabled, webhook_subscription_create,
--     set_ai_opt_in through recent auth; invite_staff, revoke_invitation, set_member_roles, retention_settings_set, request_tenant_export above).
create function pg_temp.recent_ok(p_session uuid, p_level text) returns boolean language plpgsql as $f$
declare
  v boolean;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', 'c1410000-0000-4000-8000-000000000101', 'role', 'authenticated',
    'aal', 'aal1', 'session_id', p_session,
    'amr', json_build_array(json_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text, true);
  v := private.recent_auth_ok(p_level);
  perform set_config('request.jwt.claims', '', true);
  return v;
end
$f$;
select is(pg_temp.recent_ok('c1410000-0000-4000-8000-00000000dead', 'sensitive'), false, 'recent_auth_ok(sensitive): a fresh password on an ended session fails');
select is(pg_temp.recent_ok('c1410000-0000-4000-8000-00000000a001', 'sensitive'), true, 'control: recent_auth_ok(sensitive) passes on the live session');
select is(pg_temp.recent_ok('c1410000-0000-4000-8000-00000000dead', 'most-sensitive'), false, 'recent_auth_ok(most-sensitive): ended session fails (as before)');
select alike(pg_temp.dead($$select public.api_key_create('c1410000-0000-4000-8000-00000000000a', 'Synthetic key', array['slots:read'], 'clq_live_ccccccc', repeat('c', 64), 'cccc')::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'api_key_create refuses the ended session (recent authentication fails on it)');
select alike(pg_temp.dead($$select public.api_v1_set_enabled('c1410000-0000-4000-8000-00000000000a', true)::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'api_v1_set_enabled refuses the ended session (recent authentication fails on it)');
select alike(pg_temp.dead($$select public.webhook_subscription_create('c1410000-0000-4000-8000-00000000000a', 'https://hooks.example.test/c141b', array['patient.created'])::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'webhook_subscription_create refuses the ended session (recent authentication fails on it)');
select alike(pg_temp.dead($$select public.set_ai_opt_in('c1410000-0000-4000-8000-00000000000a', true, 'synthetic')::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'set_ai_opt_in refuses the ended session (recent authentication fails on it)');
select is((select count(*)::int from public.api_keys where tenant_id = 'c1410000-0000-4000-8000-00000000000a'), 0, 'nothing was created by the refused calls');
select unalike(pg_temp.live($$select public.api_key_create('c1410000-0000-4000-8000-00000000000a', 'Synthetic key', array['slots:read'], 'clq_live_ccccccc', repeat('c', 64), 'cccc')::text$$),
  'error:%', 'control: api_key_create with the live session and a fresh password succeeds');

-- 1c. The RLS write paths.
select is(pg_temp.dead($$with r as (update public.api_keys set revoked_at = now() where tenant_id = 'c1410000-0000-4000-8000-00000000000a' returning 1) select count(*)::text from r$$),
  'ok:0', 'api_keys_update: the ended session revokes nothing (0 rows)');
select is(pg_temp.dead($$with r as (delete from public.webhook_subscriptions where id = 'c1410000-0000-4000-8000-000000005001' returning 1) select count(*)::text from r$$),
  'ok:0', 'webhook_subscriptions_delete: the ended session deletes nothing (0 rows)');
select is(pg_temp.live($$with r as (update public.api_keys set revoked_at = now() where tenant_id = 'c1410000-0000-4000-8000-00000000000a' returning 1) select count(*)::text from r$$),
  'ok:1', 'control: the live session revokes the key');
select is(pg_temp.live($$with r as (delete from public.webhook_subscriptions where id = 'c1410000-0000-4000-8000-000000005001' returning 1) select count(*)::text from r$$),
  'ok:1', 'control: the live session deletes the subscription');

-- 2. SEC-14-021: three resends per invitation.
create temp table inv as
  select (pg_temp.live($$select (public.invite_staff('c1410000-0000-4000-8000-00000000000a', 'c141-resend@example.test', array['nurse']) ->> 'id')$$)) as r;
select ok((select r from inv) ~ '^ok:[0-9a-f-]{36}$', 'an invitation is created');
select is((select string_agg(pg_temp.live(format('select (public.resend_invitation(%L) ->> %L)', substr(r, 4), 'token_version')), ',') from inv, generate_series(1, 3)),
  'ok:2,ok:3,ok:4', 'three resends are allowed (token versions 2, 3, 4)');
select is((select pg_temp.live(format('select public.resend_invitation(%L)::text', substr(r, 4))) from inv),
  'error:P0001:RATE_LIMITED', 'SEC-14-021: the 4th resend of the same invitation is refused');
select is((select token_version from public.invitations where id = (select substr(r, 4)::uuid from inv)), 4,
  'the refused resend changed nothing');

select * from finish();
rollback;
