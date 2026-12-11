-- review_fixes_11.test.sql — V2-11 11-07 (migration 000175; 11-REVIEW.md triage).
--   1. private.recent_auth_ok: no factor (password 9 / 11 min, no amr, an emailed code only); a factor 3 days old (aal1 refused, aal2 with a fresh
--      or an old totp); a factor counts only with a password no older than 600 s before its enrolment (HIGH-2; 11-07b: at any factor age, a 3-day-old
--      factor on a session whose password is 4 days old is refused); most-sensitive and a dead session; my_totp_factor answers the enrolment time.
--   2. HIGH-1 / L-2: every D-11 command at aal1 with an 11-minute-old password is refused RECENT_AUTH_REQUIRED and writes nothing; with a fresh password
--      it passes (transfer_ownership, change_member_role grant and demotion, remove_member of an admin, api_v1_set_enabled, webhook_secret_rotate,
--      set_ai_opt_in, api_key_create, webhook_subscription_create); a role change outside owner/admin needs nothing; the direct INSERTs are refused.
--   3. MEDIUM-1: the session scope keys the bucket by the JWT session id; a token without one is refused.
--   4. MEDIUM-3: log_auth_event marks its rows source = 'app', stops at 10 a minute per user without writing, and the maintained counter equals the rows.
--   5. I L-5: the referral directory listing moves the settings version (one bump).
--   6. FF-17: view_patient_record is gone (review_fixes_09e.test.sql).
--   7. 11-07b: invite_staff / resend_invitation of an owner/admin invitation, suspend_member / reactivate_member of an admin, and re-enabling a webhook
--      (is_active false -> true) need recent authentication; doctor invitations, a nurse target and disabling a webhook do not.
-- Synthetic data only; the file rolls back.
begin;
select plan(75);

insert into auth.users (id, email) values
  ('c1750000-0000-4000-8000-000000000101', 'c175-owner@example.test'),
  ('c1750000-0000-4000-8000-000000000102', 'c175-admin@example.test'),
  ('c1750000-0000-4000-8000-000000000103', 'c175-nurse@example.test'),
  ('c1750000-0000-4000-8000-000000000104', 'c175-admin2@example.test'),
  ('c1750000-0000-4000-8000-000000000105', 'c175-totp-old@example.test'),
  ('c1750000-0000-4000-8000-000000000106', 'c175-totp-new@example.test'),
  ('c1750000-0000-4000-8000-000000000107', 'c175-totp-second-device@example.test');
insert into public.tenants (id, name) values ('c1750000-0000-4000-8000-00000000000a', 'Synthetic 000175 Clinic A');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id = 'c1750000-0000-4000-8000-00000000000a';
insert into public.memberships (id, user_id, tenant_id, role, status, full_name) values
  ('c1750000-0000-4000-8000-00000000a101', 'c1750000-0000-4000-8000-000000000101', 'c1750000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner'),
  ('c1750000-0000-4000-8000-00000000a102', 'c1750000-0000-4000-8000-000000000102', 'c1750000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin'),
  ('c1750000-0000-4000-8000-00000000a103', 'c1750000-0000-4000-8000-000000000103', 'c1750000-0000-4000-8000-00000000000a', 'nurse', 'active', 'Synthetic Nurse'),
  ('c1750000-0000-4000-8000-00000000a104', 'c1750000-0000-4000-8000-000000000104', 'c1750000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin Two');
insert into auth.sessions (id, user_id, created_at, updated_at, aal) values
  ('c1750000-0000-4000-8000-00000000d101', 'c1750000-0000-4000-8000-000000000101', now(), now(), 'aal1'),
  ('c1750000-0000-4000-8000-00000000d105', 'c1750000-0000-4000-8000-000000000105', now(), now(), 'aal2'),
  ('c1750000-0000-4000-8000-00000000d106', 'c1750000-0000-4000-8000-000000000106', now(), now(), 'aal2'),
  ('c1750000-0000-4000-8000-00000000d107', 'c1750000-0000-4000-8000-000000000107', now(), now(), 'aal2');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret) values
  ('c1750000-0000-4000-8000-00000000f105', 'c1750000-0000-4000-8000-000000000105', 'Synthetic', 'totp', 'verified', now() - interval '3 days', now(), 'SYNTHETICSECRET'),
  ('c1750000-0000-4000-8000-00000000f106', 'c1750000-0000-4000-8000-000000000106', 'Synthetic', 'totp', 'verified', now() - interval '2 hours', now(), 'SYNTHETICSECRET'),
  ('c1750000-0000-4000-8000-00000000f107', 'c1750000-0000-4000-8000-000000000107', 'Synthetic', 'totp', 'verified', now() - interval '3 days', now(), 'SYNTHETICSECRET');
insert into public.webhook_subscriptions (id, tenant_id, endpoint_url, event_types, signing_secret, created_by) values
  ('c1750000-0000-4000-8000-000000006001', 'c1750000-0000-4000-8000-00000000000a', 'https://hooks.example.test/c175', array['patient.created'],
   'whsec_' || repeat('ab', 24), 'c1750000-0000-4000-8000-000000000101');

-- Claims -------------------------------------------------------------------------------------------------------------------
-- amr entries: p_password / p_totp are ages in seconds (null = no entry); p_aal; the session id of the user's fixture session (or p_session).
create function pg_temp.claims(p_user text, p_aal text, p_password int, p_totp int default null, p_session uuid default null) returns jsonb language sql as $f$
  select jsonb_strip_nulls(jsonb_build_object(
    'sub', ('c1750000-0000-4000-8000-000000000' || p_user)::uuid, 'role', 'authenticated', 'aal', p_aal,
    'session_id', coalesce(p_session, (select s.id from auth.sessions s where s.user_id = ('c1750000-0000-4000-8000-000000000' || p_user)::uuid limit 1)),
    'amr', (select coalesce(jsonb_agg(e), '[]'::jsonb) from (
              select jsonb_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint - p_password) e where p_password is not null
              union all
              select jsonb_build_object('method', 'totp', 'timestamp', floor(extract(epoch from now()))::bigint - p_totp) where p_totp is not null) x)))
$f$;
-- As the claims' user (role authenticated): run p_sql (one value) and KEEP its effects; 'error:<sqlstate>:<message>'.
create function pg_temp.as_c(p_claims jsonb, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  perform set_config('request.jwt.claims', p_claims::text, true);
  perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'c1750000-0000-4000-8000-00000000000a')::text, true);
  begin
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role; v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end $f$;
-- private.recent_auth_ok under the claims (as postgres: the function is reached only from definer commands).
create function pg_temp.ok(p_claims jsonb, p_level text default 'sensitive') returns boolean language plpgsql as $f$
declare v boolean;
begin
  perform set_config('request.jwt.claims', p_claims::text, true);
  v := private.recent_auth_ok(p_level);
  perform set_config('request.jwt.claims', '', true);
  return v;
end $f$;
create function pg_temp.fresh(p_user text) returns jsonb language sql as $f$ select pg_temp.claims(p_user, 'aal1', 5) $f$;
create function pg_temp.stale(p_user text) returns jsonb language sql as $f$ select pg_temp.claims(p_user, 'aal1', 660) $f$;
create function pg_temp.audits(p_action text) returns int language sql as $f$
  select count(*)::int from public.audit_logs where tenant_id = 'c1750000-0000-4000-8000-00000000000a' and action = p_action $f$;

-- 1. The rule ----------------------------------------------------------------------------------------------------------------
select ok(pg_temp.ok(pg_temp.claims('101', 'aal1', 540)), 'no factor: a password 9 minutes old passes');
select ok(not pg_temp.ok(pg_temp.claims('101', 'aal1', 660)), 'no factor: a password 11 minutes old is refused');
select ok(not pg_temp.ok(pg_temp.claims('101', 'aal1', null)), 'no factor: no amr entry is refused');
select ok(not pg_temp.ok(jsonb_build_object('sub', 'c1750000-0000-4000-8000-000000000101', 'role', 'authenticated', 'aal', 'aal1',
  'amr', jsonb_build_array(jsonb_build_object('method', 'otp', 'timestamp', floor(extract(epoch from now()))::bigint)))), 'no factor: an emailed code never counts');
select ok(not pg_temp.ok(jsonb_build_object('role', 'anon')), 'no user: refused');
select ok(not pg_temp.ok(pg_temp.claims('105', 'aal1', 5)), 'factor (3 days old): a fresh password at aal1 is refused');
select ok(pg_temp.ok(pg_temp.claims('105', 'aal2', 9000, 5)), 'factor (3 days old): aal2 with a fresh code passes (the password may be old, not older than the factor)');
select ok(not pg_temp.ok(pg_temp.claims('105', 'aal2', 9000, 660)), 'factor (3 days old): aal2 with an 11-minute-old code is refused');
select ok(not pg_temp.ok(pg_temp.claims('106', 'aal2', 9000, 5)),
  'HIGH-2: a factor enrolled 2 h ago with a password 2.5 h old (more than 600 s before the enrolment) gives nothing');
select ok(pg_temp.ok(pg_temp.claims('106', 'aal2', 7500, 5)),
  'HIGH-2: the same factor with a password 125 min old (at most 600 s before the enrolment) passes');
select ok(pg_temp.ok(pg_temp.claims('106', 'aal2', 60, 5)), 'HIGH-2: a password entered after the enrolment passes (a later sign-in)');
select ok(not pg_temp.ok(pg_temp.claims('107', 'aal2', 345600, 5)),
  '11-07b: no 24-hour escape: a factor 3 days old on a session whose password is 4 days old (before the enrolment - 600 s) gives nothing');
select ok(pg_temp.ok(pg_temp.claims('101', 'aal1', 5), 'most-sensitive'), 'most-sensitive: a live session passes');
select ok(not pg_temp.ok(pg_temp.claims('101', 'aal1', 5, null, gen_random_uuid()), 'most-sensitive'), 'most-sensitive: a dead session is refused');
select ok(not pg_temp.ok(pg_temp.claims('101', 'aal1', 5), 'anything'), 'an unknown level is refused');
select is(pg_temp.as_c(pg_temp.claims('106', 'aal2', 60, 5), $$select (public.my_totp_factor() ->> 'enrolled')$$), 'true', 'my_totp_factor: enrolled');
select ok((pg_temp.as_c(pg_temp.claims('106', 'aal2', 60, 5), $$select (public.my_totp_factor() ->> 'enrolled_at')$$))::timestamptz
            = (select created_at from auth.mfa_factors where id = 'c1750000-0000-4000-8000-00000000f106'), 'my_totp_factor: the enrolment time');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.my_totp_factor()::text$$), '{"enrolled": false, "enrolled_at": null}', 'my_totp_factor: no factor');

-- 2. The commands --------------------------------------------------------------------------------------------------------------
-- CLQ-19 (review 2026-12-11): change_member_role is closed to every API role; roles change only through set_member_roles.
select matches(pg_temp.as_c(pg_temp.stale('101'), $$select public.change_member_role('c1750000-0000-4000-8000-00000000a103', 'admin')::text$$),
  '^error:42501:', 'change_member_role: an owner cannot call it (stale session)');
select matches(pg_temp.as_c(pg_temp.stale('101'), $$select (public.change_member_role('c1750000-0000-4000-8000-00000000a102', 'doctor')).role$$),
  '^error:42501:', 'change_member_role: demoting an admin through it is refused');
select is((select role from public.memberships where id = 'c1750000-0000-4000-8000-00000000a102'), 'admin', 'and the admin is still an admin');
select matches(pg_temp.as_c(pg_temp.stale('101'), $$select (public.change_member_role('c1750000-0000-4000-8000-00000000a103', 'doctor')).role$$),
  '^error:42501:', 'change_member_role: a change outside owner/admin is refused too');
select matches(pg_temp.as_c(pg_temp.fresh('101'), $$select (public.change_member_role('c1750000-0000-4000-8000-00000000a103', 'admin')).role$$),
  '^error:42501:', 'change_member_role: a fresh password does not open it (an admin grant)');
select matches(pg_temp.as_c(pg_temp.fresh('101'), $$select (public.change_member_role('c1750000-0000-4000-8000-00000000a103', 'owner')).role$$),
  '^error:42501:', 'change_member_role: nor can an owner mint a co-owner through it (PO D4 point 3)');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.remove_member('c1750000-0000-4000-8000-00000000a104', 'Synthetic reason')::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'remove_member (L-2): removing an admin with an 11-minute-old password is refused');
select is((select status from public.memberships where id = 'c1750000-0000-4000-8000-00000000a104'), 'active', 'and the admin stays active');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.transfer_ownership('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-00000000a102', false, gen_random_uuid())::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'transfer_ownership: an 11-minute-old password is refused');
select is(pg_temp.as_c(pg_temp.claims('101', 'aal1', 5, null, gen_random_uuid()),
    $$select public.transfer_ownership('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-00000000a102', false, gen_random_uuid())::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'transfer_ownership (most-sensitive): a fresh password on an ended session is refused');
select is(pg_temp.audits('staff.owner_transferred'), 0, 'no transfer happened');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.api_v1_set_enabled('c1750000-0000-4000-8000-00000000000a', true)::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'api_v1_set_enabled: an 11-minute-old password is refused');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.api_v1_set_enabled('c1750000-0000-4000-8000-00000000000a', true)::text$$),
  'true', 'api_v1_set_enabled: a fresh password passes');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.webhook_secret_rotate('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-000000006001')::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'webhook_secret_rotate: an 11-minute-old password is refused');
select is((select signing_secret from public.webhook_subscriptions where id = 'c1750000-0000-4000-8000-000000006001'), 'whsec_' || repeat('ab', 24), 'and the secret is unchanged');
select matches(pg_temp.as_c(pg_temp.fresh('101'), $$select public.webhook_secret_rotate('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-000000006001') ->> 'secret'$$),
  '^whsec_[0-9a-f]{48}$', 'webhook_secret_rotate: a fresh password passes');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select (public.set_ai_opt_in('c1750000-0000-4000-8000-00000000000a', true, 'ai-terms-v1')).enabled::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'set_ai_opt_in: an 11-minute-old password is refused');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select (public.set_ai_opt_in('c1750000-0000-4000-8000-00000000000a', true, 'ai-terms-v1')).enabled::text$$),
  'true', 'set_ai_opt_in: a fresh password passes');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.api_key_create('c1750000-0000-4000-8000-00000000000a', 'Synthetic key', array['slots:read'], 'clq_live_aaaaaaa', repeat('a', 64), 'aaaa')::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'api_key_create: an 11-minute-old password is refused');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.api_key_create('c1750000-0000-4000-8000-00000000000a', 'Synthetic key', array['slots:read'], 'clq_live_aaaaaaa', repeat('a', 64), 'aaaa') ->> 'last4'$$),
  'aaaa', 'api_key_create: a fresh password passes');
select is((select k.created_by::text || '|' || (k.principal_membership_id = 'c1750000-0000-4000-8000-00000000a101')::text from public.api_keys k where k.key_hash = repeat('a', 64)),
  'c1750000-0000-4000-8000-000000000101|true', 'the creator and the principal are the caller');
select is(pg_temp.audits('api_key.create'), 1, 'api_key_create writes one audit row');
select is(pg_temp.as_c(pg_temp.claims('105', 'aal1', 5), $$select public.api_key_create('c1750000-0000-4000-8000-00000000000a', 'Other', array['slots:read'], 'clq_live_bbbbbbb', repeat('b', 64), 'bbbb')::text$$),
  'error:P0002:NOT_FOUND', 'api_key_create: a user without the clinic is refused');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.webhook_subscription_create('c1750000-0000-4000-8000-00000000000a', 'https://hooks.example.test/new', array['patient.created'])::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', 'webhook_subscription_create: an 11-minute-old password is refused');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.webhook_subscription_create('c1750000-0000-4000-8000-00000000000a', 'https://hooks.example.test/new?token=x', array['patient.created']) ->> 'endpoint_url'$$),
  'https://hooks.example.test/new?token=x', 'webhook_subscription_create: a fresh password passes');
select is((select metadata ->> 'reason' from public.audit_logs where tenant_id = 'c1750000-0000-4000-8000-00000000000a' and action = 'webhook.create'),
  'Webhook subscription registered for https://hooks.example.test', 'the audit row names the origin only');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.webhook_subscription_create('c1750000-0000-4000-8000-00000000000a', 'http://hooks.example.test/x', array['patient.created'])::text$$),
  'error:P0001:INPUT_INVALID', 'webhook_subscription_create: https only');

select matches(pg_temp.as_c(pg_temp.fresh('101'), $$insert into public.api_keys (tenant_id, name, key_prefix, key_hash, created_by, scopes, last4)
    values ('c1750000-0000-4000-8000-00000000000a', 'Direct', 'clq_live_ccccccc', repeat('c', 64), 'c1750000-0000-4000-8000-000000000101', array['slots:read'], 'cccc') returning 'ok'$$),
  '^error:42501:', 'HIGH-1: a direct INSERT into api_keys is refused (no grant)');
select matches(pg_temp.as_c(pg_temp.fresh('101'), $$insert into public.webhook_subscriptions (tenant_id, endpoint_url, event_types, signing_secret)
    values ('c1750000-0000-4000-8000-00000000000a', 'https://hooks.example.test/d', array['ping'], 'whsec_' || repeat('cd', 24)) returning 'ok'$$),
  '^error:42501:', 'HIGH-1: a direct INSERT into webhook_subscriptions is refused (no grant)');
select matches(pg_temp.as_c(pg_temp.fresh('101'), $$update public.webhook_subscriptions set endpoint_url = 'https://evil.example.test/' where id = 'c1750000-0000-4000-8000-000000006001' returning 'ok'$$),
  '^error:42501:', 'HIGH-1: a member cannot redirect a webhook (no UPDATE of endpoint_url)');

-- 7. 11-07b: invitations, suspension, webhook re-enable -----------------------------------------------------------------------
select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.invite_staff('c1750000-0000-4000-8000-00000000000a', 'c175-new-admin@example.test', 'admin')::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', '11-07b: invite_staff of an admin with an 11-minute-old password is refused');
select is((select count(*)::int from public.invitations where invited_address = 'c175-new-admin@example.test'), 0, 'and no invitation was written');
select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.invite_staff('c1750000-0000-4000-8000-00000000000a', 'c175-new-owner@example.test', 'owner')::text$$),
  'error:P0001:OWNER_VIA_TRANSFER', '11-07b: invite_staff of an owner is refused (CLQ-19, 000199: never an owner invitation)');
select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.invite_staff('c1750000-0000-4000-8000-00000000000a', 'c175-new-doctor@example.test', 'doctor') ->> 'role'$$),
  'doctor', 'invite_staff of a doctor needs no recent authentication');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.invite_staff('c1750000-0000-4000-8000-00000000000a', 'c175-new-admin@example.test', 'admin') ->> 'role'$$),
  'admin', 'invite_staff of an admin with a fresh password passes');
select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.resend_invitation((select id from public.invitations where invited_address = 'c175-new-admin@example.test'))::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', '11-07b: resending an admin invitation with an 11-minute-old password is refused');
select is((select token_version from public.invitations where invited_address = 'c175-new-admin@example.test'), 1, 'and the invitation was not re-issued');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.resend_invitation((select id from public.invitations where invited_address = 'c175-new-admin@example.test')) ->> 'token_version'$$),
  '2', 'resending it with a fresh password passes');
select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.resend_invitation((select id from public.invitations where invited_address = 'c175-new-doctor@example.test')) ->> 'token_version'$$),
  '2', 'resending a doctor invitation needs no recent authentication');

select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.suspend_member('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-00000000a102', gen_random_uuid())::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', '11-07b: suspending an admin with an 11-minute-old password is refused');
select is((select status from public.memberships where id = 'c1750000-0000-4000-8000-00000000a102'), 'active', 'and the admin stays active');
select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.suspend_member('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-00000000a103', gen_random_uuid()) ->> 'status'$$),
  'suspended', 'suspending a nurse needs no recent authentication');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.suspend_member('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-00000000a102', gen_random_uuid()) ->> 'status'$$),
  'suspended', 'suspending the admin with a fresh password passes');
select is(pg_temp.as_c(pg_temp.stale('101'), $$select public.reactivate_member('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-00000000a102', gen_random_uuid())::text$$),
  'error:P0001:RECENT_AUTH_REQUIRED', '11-07b: reactivating an admin with an 11-minute-old password is refused');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select public.reactivate_member('c1750000-0000-4000-8000-00000000000a', 'c1750000-0000-4000-8000-00000000a102', gen_random_uuid()) ->> 'status'$$),
  'active', 'reactivating the admin with a fresh password passes');

select is(pg_temp.as_c(pg_temp.stale('101'), $$update public.webhook_subscriptions set is_active = false where id = 'c1750000-0000-4000-8000-000000006001' returning 'ok'$$),
  'ok', 'disabling a webhook needs no recent authentication');
select is(pg_temp.as_c(pg_temp.stale('101'), $$update public.webhook_subscriptions set is_active = true where id = 'c1750000-0000-4000-8000-000000006001' returning 'ok'$$),
  'error:P0001:RECENT_AUTH_REQUIRED', '11-07b: re-enabling a webhook with an 11-minute-old password is refused');
select is((select is_active from public.webhook_subscriptions where id = 'c1750000-0000-4000-8000-000000006001'), false, 'and it stays disabled');
select is(pg_temp.as_c(pg_temp.fresh('101'), $$update public.webhook_subscriptions set is_active = true where id = 'c1750000-0000-4000-8000-000000006001' returning 'ok'$$),
  'ok', 're-enabling it with a fresh password passes');

-- 3. The session scope ---------------------------------------------------------------------------------------------------------
select is(pg_temp.as_c(pg_temp.fresh('101'), $$select remaining::text from public.rate_limit_hit('auth.reauth.session')$$), '9', 'auth.reauth.session: the first hit of a session leaves 9');
select is(pg_temp.as_c(pg_temp.claims('101', 'aal1', 5, null, gen_random_uuid()), $$select remaining::text from public.rate_limit_hit('auth.reauth.session')$$), '9',
  'another session of the same user has its own bucket');
select is(pg_temp.as_c(jsonb_build_object('sub', 'c1750000-0000-4000-8000-000000000101', 'role', 'authenticated'), $$select remaining::text from public.rate_limit_hit('auth.reauth.session')$$),
  'error:42501:UNAUTHENTICATED', 'a token without a session id is refused');

-- 4. Auth events ---------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_c(pg_temp.fresh('103'),
    $$select string_agg(public.log_auth_event('c1750000-0000-4000-8000-000000000103', 'auth.sign_in', 'password', 'aal1', null, null)::text, ',') from generate_series(1, 11)$$),
  'true,true,true,true,true,true,true,true,true,true,false', 'MEDIUM-3: the 11th event of a user in a minute is refused');
select is((select count(*)::text || '|' || string_agg(distinct source, ',') from ops.auth_events where user_id = 'c1750000-0000-4000-8000-000000000103'), '10|app',
  'ten rows, marked source = app; the refused one wrote nothing');
select is((select n from ops.auth_events_count), (select count(*) from ops.auth_events), 'the maintained counter equals the rows');
delete from ops.auth_events where user_id = 'c1750000-0000-4000-8000-000000000103';
select is((select n from ops.auth_events_count), (select count(*) from ops.auth_events), 'and after a delete');

-- 5. The referral directory listing is a settings change -----------------------------------------------------------------------
-- The earlier commands of this transaction already raised the settings version (one bump per transaction): forget that, as a new transaction would.
update public.clinic_versions set last_xact = null where tenant_id = 'c1750000-0000-4000-8000-00000000000a';
create temp table v0 as select version from public.clinic_versions where tenant_id = 'c1750000-0000-4000-8000-00000000000a' and domain = 'settings';
update public.tenants set referral_directory_listed = not referral_directory_listed where id = 'c1750000-0000-4000-8000-00000000000a';
select is((select version from public.clinic_versions where tenant_id = 'c1750000-0000-4000-8000-00000000000a' and domain = 'settings') - (select version from v0), 1::bigint,
  'I L-5: the listing moves the settings version once');

select * from finish();
rollback;
