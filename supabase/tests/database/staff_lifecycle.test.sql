-- staff_lifecycle.test.sql — V2-11 plan 11-03 (D-6, D-7; AUTH-05 UI; threat T-11-03). Migration 000173_staff_lifecycle.
--   1. catalogue: definer flags, lock_timeout, EXECUTE grants of the three commands, team_page INVOKER, the auth helper;
--   2. suspend_member role matrix and refusals (anon, no staff:invite, admin on the owner or another admin, self, another clinic, no request id);
--   3. suspend effects: status, sessions ended when it is the only active clinic (D-6), kept for a member active elsewhere, audit, replay, again =
--      MEMBER_NOT_ACTIVE; the suspended member: no full clinic, has_permission false, no rows; the other clinic still works;
--   4. reactivate_member: refusals, access restored, audit;
--   5. transfer_ownership: non-owner, non-admin, suspended admin, NULL step-down, the caller; transfer, replay, step down (one statement), the
--      last-owner guard after a step down;
--   6. team_page: NULL for a role without staff:invite, another clinic, a forged tenant, anon; members (active, suspended, never removed), emails
--      and last sign-in only of the clinic's own members, invitations, versions.
-- Synthetic data only; the file rolls back.
begin;
select plan(63);

-- Fixtures ----------------------------------------------------------------------------------------------------------------
-- Clinic A: owner, admin1, admin2, doctor (A only), nurse, receptionist, dual (receptionist in A and in B), a removed doctor.
-- Clinic B: owner B, dual. Clinic C: a single owner and an admin (step-down case).
insert into auth.users (id, email, email_confirmed_at, last_sign_in_at) values
  ('c1130000-0000-4000-8000-000000000101', 'c113-owner-a@example.test', now(), now() - interval '1 day'),
  ('c1130000-0000-4000-8000-000000000102', 'c113-admin1-a@example.test', now(), null),
  ('c1130000-0000-4000-8000-000000000103', 'c113-admin2-a@example.test', now(), null),
  ('c1130000-0000-4000-8000-000000000104', 'c113-doctor-a@example.test', now(), now() - interval '2 hours'),
  ('c1130000-0000-4000-8000-000000000105', 'c113-nurse-a@example.test', now(), null),
  ('c1130000-0000-4000-8000-000000000106', 'c113-recep-a@example.test', now(), null),
  ('c1130000-0000-4000-8000-000000000107', 'c113-dual@example.test', now(), null),
  ('c1130000-0000-4000-8000-000000000108', 'c113-removed-a@example.test', now(), now()),
  ('c1130000-0000-4000-8000-000000000201', 'c113-owner-b@example.test', now(), null),
  ('c1130000-0000-4000-8000-000000000301', 'c113-owner-c@example.test', now(), null),
  ('c1130000-0000-4000-8000-000000000302', 'c113-admin-c@example.test', now(), null);
insert into public.tenants (id, name) values
  ('c1130000-0000-4000-8000-00000000000a', 'Synthetic 11-03 Clinic A'),
  ('c1130000-0000-4000-8000-00000000000b', 'Synthetic 11-03 Clinic B'),
  ('c1130000-0000-4000-8000-00000000000c', 'Synthetic 11-03 Clinic C');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000000b', 'c1130000-0000-4000-8000-00000000000c');
insert into public.memberships (id, user_id, tenant_id, role, status, full_name) values
  ('c1130000-0000-4000-8000-00000000a101', 'c1130000-0000-4000-8000-000000000101', 'c1130000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner'),
  ('c1130000-0000-4000-8000-00000000a102', 'c1130000-0000-4000-8000-000000000102', 'c1130000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin One'),
  ('c1130000-0000-4000-8000-00000000a103', 'c1130000-0000-4000-8000-000000000103', 'c1130000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin Two'),
  ('c1130000-0000-4000-8000-00000000a104', 'c1130000-0000-4000-8000-000000000104', 'c1130000-0000-4000-8000-00000000000a', 'doctor', 'active', 'Synthetic Doctor'),
  ('c1130000-0000-4000-8000-00000000a105', 'c1130000-0000-4000-8000-000000000105', 'c1130000-0000-4000-8000-00000000000a', 'nurse', 'active', 'Synthetic Nurse'),
  ('c1130000-0000-4000-8000-00000000a106', 'c1130000-0000-4000-8000-000000000106', 'c1130000-0000-4000-8000-00000000000a', 'receptionist', 'active', 'Synthetic Reception'),
  ('c1130000-0000-4000-8000-00000000a107', 'c1130000-0000-4000-8000-000000000107', 'c1130000-0000-4000-8000-00000000000a', 'receptionist', 'active', 'Synthetic Dual'),
  ('c1130000-0000-4000-8000-00000000b201', 'c1130000-0000-4000-8000-000000000201', 'c1130000-0000-4000-8000-00000000000b', 'owner', 'active', 'Synthetic Owner B'),
  ('c1130000-0000-4000-8000-00000000b107', 'c1130000-0000-4000-8000-000000000107', 'c1130000-0000-4000-8000-00000000000b', 'receptionist', 'active', 'Synthetic Dual B'),
  ('c1130000-0000-4000-8000-00000000c301', 'c1130000-0000-4000-8000-000000000301', 'c1130000-0000-4000-8000-00000000000c', 'owner', 'active', 'Synthetic Owner C'),
  ('c1130000-0000-4000-8000-00000000c302', 'c1130000-0000-4000-8000-000000000302', 'c1130000-0000-4000-8000-00000000000c', 'admin', 'active', 'Synthetic Admin C');
insert into public.memberships (id, user_id, tenant_id, role, status, removed_at, full_name) values
  ('c1130000-0000-4000-8000-00000000a108', 'c1130000-0000-4000-8000-000000000108', 'c1130000-0000-4000-8000-00000000000a', 'doctor', 'removed', now(), 'Synthetic Removed');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1130000-0000-4000-8000-000000001001', 'c1130000-0000-4000-8000-00000000000a', 'Synthetic Patient A', '+919000001131', 'c1130000-0000-4000-8000-000000000101'),
  ('c1130000-0000-4000-8000-000000001002', 'c1130000-0000-4000-8000-00000000000b', 'Synthetic Patient B', '+919000001132', 'c1130000-0000-4000-8000-000000000201');
insert into public.invitations (id, tenant_id, role, invited_address, token_hash, expires_at, created_by) values
  ('c1130000-0000-4000-8000-00000000f001', 'c1130000-0000-4000-8000-00000000000a', 'nurse', 'c113-pending@example.test', repeat('1', 64), now() + interval '3 days', 'c1130000-0000-4000-8000-000000000101'),
  ('c1130000-0000-4000-8000-00000000f002', 'c1130000-0000-4000-8000-00000000000a', 'doctor', 'c113-expired@example.test', repeat('2', 64), now() - interval '1 day', 'c1130000-0000-4000-8000-000000000101'),
  ('c1130000-0000-4000-8000-00000000f003', 'c1130000-0000-4000-8000-00000000000b', 'nurse', 'c113-pending-b@example.test', repeat('3', 64), now() + interval '3 days', 'c1130000-0000-4000-8000-000000000201');
insert into auth.sessions (id, user_id, created_at, updated_at, aal) values
  ('c1130000-0000-4000-8000-00000000d001', 'c1130000-0000-4000-8000-000000000104', now(), now(), 'aal1'),
  ('c1130000-0000-4000-8000-00000000d002', 'c1130000-0000-4000-8000-000000000104', now(), now(), 'aal1'),
  ('c1130000-0000-4000-8000-00000000d003', 'c1130000-0000-4000-8000-000000000107', now(), now(), 'aal1'),
  ('c1130000-0000-4000-8000-00000000d004', 'c1130000-0000-4000-8000-000000000105', now(), now(), 'aal1'),
  -- V2-11 11-07: the owners' own live sessions (transfer_ownership is most-sensitive in the database: session_is_live).
  ('c1130000-0000-4000-8000-00000000d101', 'c1130000-0000-4000-8000-000000000101', now(), now(), 'aal1'),
  ('c1130000-0000-4000-8000-00000000d301', 'c1130000-0000-4000-8000-000000000301', now(), now(), 'aal1');

-- Helpers -------------------------------------------------------------------------------------------------------------------
-- As p_user (anon when null) with the x-clinicos-tenant header p_header: run p_sql (one value), KEEP its effects; 'denied:<msg>' (42501) or
-- 'error:<sqlstate>:<msg>'.
create function pg_temp.exec_as(p_user uuid, p_header uuid, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '', true);
  perform set_config('request.jwt.claims',
    case when p_user is null then '' else jsonb_build_object('sub', p_user, 'role', 'authenticated', 'session_id', (select x.id from auth.sessions x where x.user_id = p_user order by x.id limit 1), 'aal', 'aal1', 'amr', jsonb_build_array(jsonb_build_object('method', 'password', 'timestamp', floor(extract(epoch from now()))::bigint)))::text end, true);
  perform set_config('request.headers',
    case when p_header is null then '' else json_build_object('x-clinicos-tenant', p_header)::text end, true);
  begin
    if p_user is null then set local role anon; else set local role authenticated; end if;
    execute p_sql into v_out;
    reset role;
  exception
    when insufficient_privilege then v_out := 'denied:' || sqlerrm;
    when others then v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
-- Shorthands for clinic A / B / C.
create function pg_temp.a(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('c1130000-0000-4000-8000-000000000' || p_user)::uuid, 'c1130000-0000-4000-8000-00000000000a', p_sql) $f$;
create function pg_temp.b(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('c1130000-0000-4000-8000-000000000' || p_user)::uuid, 'c1130000-0000-4000-8000-00000000000b', p_sql) $f$;
create function pg_temp.c(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('c1130000-0000-4000-8000-000000000' || p_user)::uuid, 'c1130000-0000-4000-8000-00000000000c', p_sql) $f$;
-- suspend / reactivate in A of membership a<n> with request id e<n>.
create function pg_temp.suspend(p_user text, p_member text, p_req text) returns text language sql as $f$
  select pg_temp.a(p_user, format($q$select public.suspend_member('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000%s', 'c1130000-0000-4000-8000-00000000e%s')::text$q$, p_member, p_req)) $f$;
create function pg_temp.reactivate(p_user text, p_member text, p_req text) returns text language sql as $f$
  select pg_temp.a(p_user, format($q$select public.reactivate_member('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000%s', 'c1130000-0000-4000-8000-00000000e%s')::text$q$, p_member, p_req)) $f$;
create function pg_temp.transfer(p_user text, p_member text, p_step text, p_req text) returns text language sql as $f$
  select pg_temp.a(p_user, format($q$select public.transfer_ownership('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000%s', %s, 'c1130000-0000-4000-8000-00000000e%s')::text$q$, p_member, p_step, p_req)) $f$;

-- 1. Catalogue ----------------------------------------------------------------------------------------------------------------
select ok(
  (select bool_and(p.prosecdef and p.proconfig @> array['search_path=""', 'lock_timeout=2s']) from pg_proc p
    where p.oid in ('public.suspend_member(uuid,uuid,uuid)'::regprocedure, 'public.reactivate_member(uuid,uuid,uuid)'::regprocedure,
                    'public.transfer_ownership(uuid,uuid,boolean,uuid)'::regprocedure)),
  'the three commands are SECURITY DEFINER with search_path '''' and lock_timeout 2s');
select is(
  (select string_agg(distinct a.grantee::regrole::text, ',') from pg_proc p, aclexplode(p.proacl) a
    where p.oid in ('public.suspend_member(uuid,uuid,uuid)'::regprocedure, 'public.reactivate_member(uuid,uuid,uuid)'::regprocedure,
                    'public.transfer_ownership(uuid,uuid,boolean,uuid)'::regprocedure, 'public.team_page(uuid)'::regprocedure,
                    'private.team_member_auth(uuid)'::regprocedure)
      and a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner),
  'authenticated', 'commands, team_page and the auth helper: EXECUTE for authenticated only');
select ok(
  (select not p.prosecdef and p.provolatile = 's' and p.proconfig @> array['search_path=""'] from pg_proc p where p.oid = 'public.team_page(uuid)'::regprocedure),
  'team_page is INVOKER, STABLE, search_path ''''');
select is(pg_temp.exec_as(null, null, $$select public.suspend_member('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000a104', gen_random_uuid())::text$$),
  'denied:permission denied for function suspend_member', 'anon cannot call suspend_member');

-- 2. Suspend refusals -----------------------------------------------------------------------------------------------------------
select is(pg_temp.suspend('106', 'a104', '001'), 'denied:FORBIDDEN', 'a receptionist (no staff:invite) cannot suspend');
select is(pg_temp.suspend('105', 'a104', '002'), 'denied:FORBIDDEN', 'a nurse cannot suspend');
select is(pg_temp.suspend('104', 'a106', '003'), 'denied:FORBIDDEN', 'a doctor cannot suspend');
select is(pg_temp.suspend('102', 'a101', '004'), 'denied:OWNER_REQUIRED', 'an admin cannot suspend the owner');
select is(pg_temp.suspend('102', 'a103', '005'), 'denied:OWNER_REQUIRED', 'an admin cannot suspend another admin');
select is(pg_temp.suspend('101', 'a101', '006'), 'error:P0001:SELF_SUSPENSION', 'the owner cannot suspend themself');
select is(pg_temp.suspend('102', 'a102', '007'), 'error:P0001:SELF_SUSPENSION', 'an admin cannot suspend themself');
select is(pg_temp.b('201', $$select public.suspend_member('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000a104', gen_random_uuid())::text$$),
  'error:P0002:MEMBER_NOT_FOUND', 'the owner of B, acting in B, cannot name clinic A (forged tenant)');
select is(pg_temp.a('101', $$select public.suspend_member('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000b107', gen_random_uuid())::text$$),
  'error:P0002:MEMBER_NOT_FOUND', 'the owner of A cannot suspend a membership of clinic B (another clinic)');
select is(pg_temp.a('101', $$select public.suspend_member('c1130000-0000-4000-8000-00000000000a', 'c1130000-0000-4000-8000-00000000a104', null)::text$$),
  'error:P0001:CLIENT_REQUEST_ID_REQUIRED', 'a suspend without a request id is refused');
select is(pg_temp.suspend('101', 'a108', '008'), 'error:P0001:MEMBER_NOT_ACTIVE', 'a removed member cannot be suspended');
select is((select count(*)::int from public.memberships where tenant_id = 'c1130000-0000-4000-8000-00000000000a' and status = 'suspended'), 0,
  'no refused call suspended anyone');

-- 3. Suspend effects ------------------------------------------------------------------------------------------------------------
select is(pg_temp.a('104', $$select count(*)::text from public.patients$$), '1', 'before: the doctor reads clinic A''s patient');
select is((pg_temp.suspend('102', 'a104', '010'))::jsonb - 'versions',
  '{"status": "suspended", "user_id": "c1130000-0000-4000-8000-000000000104", "replayed": false, "membership_id": "c1130000-0000-4000-8000-00000000a104", "sessions_revoked": 2}'::jsonb,
  'an admin suspends the doctor: status suspended, both sessions ended (their only clinic, D-6)');
select is((select status from public.memberships where id = 'c1130000-0000-4000-8000-00000000a104'), 'suspended', 'the membership is suspended');
select is((select count(*)::int from auth.sessions where user_id = 'c1130000-0000-4000-8000-000000000104'), 0, 'the doctor has no session left');
select is((select count(*)::int from auth.sessions where user_id = 'c1130000-0000-4000-8000-000000000105'), 1, 'another member''s session is kept');
select is((select actor_role || '|' || (metadata ->> 'target_user_id') || '|' || (metadata ->> 'sessions_revoked') from public.audit_logs
            where action = 'staff.suspended' and entity_id = 'c1130000-0000-4000-8000-00000000a104'),
  'admin|c1130000-0000-4000-8000-000000000104|2', 'one staff.suspended audit row: actor admin, target, sessions ended');
select is((pg_temp.suspend('102', 'a104', '010'))::jsonb ->> 'replayed', 'true', 'the same request id replays the first answer');
select is((select count(*)::int from public.audit_logs where action = 'staff.suspended' and entity_id = 'c1130000-0000-4000-8000-00000000a104'), 1,
  'the replay wrote no second audit row');
select is(pg_temp.suspend('102', 'a104', '011'), 'error:P0001:MEMBER_NOT_ACTIVE', 'a suspended member is not suspended again');
select ok((pg_temp.suspend('101', 'a105', '012'))::jsonb -> 'versions' ? 'settings', 'a suspension answers the settings version it raised');
select is(pg_temp.a('104', $$select count(*)::text from authz.full_tenant_ids()$$), '0', 'the suspended doctor has no full clinic');
select is(pg_temp.a('104', $$select public.has_permission('c1130000-0000-4000-8000-00000000000a', 'patients:view')::text$$), 'false',
  'the suspended doctor holds no permission in A');
select is(pg_temp.a('104', $$select count(*)::text from public.patients$$), '0', 'the suspended doctor reads no patient (JWT still valid)');
-- The dual member (receptionist in A and B): suspended in A, their session stays (B is active), B keeps working.
select is((pg_temp.suspend('101', 'a107', '013'))::jsonb ->> 'sessions_revoked', '0', 'a member active in another clinic keeps their sessions (D-6)');
select is((select count(*)::int from auth.sessions where user_id = 'c1130000-0000-4000-8000-000000000107'), 1, 'the dual member''s session is kept');
select is(pg_temp.a('107', $$select count(*)::text from public.patients where tenant_id = 'c1130000-0000-4000-8000-00000000000a'$$), '0',
  'the dual member reads nothing of A');
select is(pg_temp.b('107', $$select count(*)::text from public.patients$$), '1', 'the dual member still reads clinic B');

-- 4. Reactivate -------------------------------------------------------------------------------------------------------------------
select is(pg_temp.reactivate('101', 'a106', '020'), 'error:P0001:MEMBER_NOT_SUSPENDED', 'an active member is not reactivated');
select is(pg_temp.reactivate('101', 'a108', '021'), 'error:P0001:MEMBER_NOT_SUSPENDED', 'a removed member is re-invited, not reactivated');
select is(pg_temp.reactivate('106', 'a104', '022'), 'denied:FORBIDDEN', 'a receptionist cannot reactivate');
select is((pg_temp.suspend('101', 'a103', '023'))::jsonb ->> 'status', 'suspended', 'the owner suspends admin2');
select is(pg_temp.reactivate('102', 'a103', '024'), 'denied:OWNER_REQUIRED', 'an admin cannot reactivate another admin');
select is((pg_temp.reactivate('102', 'a104', '025'))::jsonb ->> 'status', 'active', 'an admin reactivates the doctor');
select is(pg_temp.a('104', $$select count(*)::text from public.patients$$), '1', 'the reactivated doctor reads clinic A again');
select is((select count(*)::int from public.audit_logs where action = 'staff.reactivated' and entity_id = 'c1130000-0000-4000-8000-00000000a104'
            and actor_role = 'admin'), 1, 'one staff.reactivated audit row');

-- 5. Owner transfer ------------------------------------------------------------------------------------------------------------------
select is(pg_temp.transfer('102', 'a102', 'false', '030'), 'denied:OWNER_REQUIRED', 'an admin cannot transfer ownership');
select is(pg_temp.transfer('101', 'a104', 'false', '031'), 'error:P0001:TRANSFER_TARGET_INVALID', 'the target must be an admin (not a doctor)');
select is(pg_temp.transfer('101', 'a103', 'false', '032'), 'error:P0001:TRANSFER_TARGET_INVALID', 'a suspended admin cannot become owner');
select is(pg_temp.transfer('101', 'a101', 'false', '033'), 'error:P0001:TRANSFER_TARGET_INVALID', 'the owner cannot transfer to themself');
select is(pg_temp.transfer('101', 'a102', 'null', '034'), 'error:P0001:INPUT_INVALID', 'step-down must be given');
select is((pg_temp.transfer('101', 'a102', 'false', '035'))::jsonb - 'versions',
  '{"role": "owner", "user_id": "c1130000-0000-4000-8000-000000000102", "replayed": false, "caller_role": "owner", "membership_id": "c1130000-0000-4000-8000-00000000a102"}'::jsonb,
  'the owner makes admin1 an owner without stepping down');
select is((select string_agg(role, ',' order by id) from public.memberships where id in ('c1130000-0000-4000-8000-00000000a101', 'c1130000-0000-4000-8000-00000000a102')),
  'owner,owner', 'both are owners');
select is((pg_temp.transfer('101', 'a102', 'false', '035'))::jsonb ->> 'replayed', 'true', 'the transfer replays by request id');
select is((select count(*)::int from public.audit_logs where action = 'staff.owner_transferred' and tenant_id = 'c1130000-0000-4000-8000-00000000000a'), 1,
  'one staff.owner_transferred audit row');
-- Clinic C: the single owner hands over and steps down; one owner remains; the new single owner is then the last owner.
select ok((pg_temp.c('301', $$select public.transfer_ownership('c1130000-0000-4000-8000-00000000000c', 'c1130000-0000-4000-8000-00000000c302', true, 'c1130000-0000-4000-8000-0000000e0040')::text$$))::jsonb -> 'versions' ? 'settings',
  'the single owner of C transfers and steps down (the settings version moves)');
select is((select string_agg(role, ',' order by id) from public.memberships where tenant_id = 'c1130000-0000-4000-8000-00000000000c'), 'admin,owner',
  'C: the old owner is an admin, the admin the owner (one owner)');
select is((select metadata ->> 'stepped_down' from public.audit_logs where action = 'staff.owner_transferred' and tenant_id = 'c1130000-0000-4000-8000-00000000000c'),
  'true', 'the audit row records the step down');
select is(pg_temp.c('301', $$select public.transfer_ownership('c1130000-0000-4000-8000-00000000000c', 'c1130000-0000-4000-8000-00000000c302', false, gen_random_uuid())::text$$),
  'denied:OWNER_REQUIRED', 'the stepped-down owner can no longer transfer');
select is(pg_temp.c('302', $$select public.suspend_member('c1130000-0000-4000-8000-00000000000c', 'c1130000-0000-4000-8000-00000000c302', gen_random_uuid())::text$$),
  'error:P0001:SELF_SUSPENSION', 'the new single owner cannot suspend themself (the clinic keeps an active owner)');

-- 6. team_page --------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.a('106', $$select coalesce(public.team_page('c1130000-0000-4000-8000-00000000000a')::text, 'NULL')$$), 'NULL',
  'a receptionist (no staff:invite) gets NULL');
select is(pg_temp.b('201', $$select coalesce(public.team_page('c1130000-0000-4000-8000-00000000000a')::text, 'NULL')$$), 'NULL',
  'the owner of B naming clinic A gets NULL (forged tenant)');
select is(pg_temp.a('101', $$select coalesce(public.team_page('c1130000-0000-4000-8000-00000000000b')::text, 'NULL')$$), 'NULL',
  'the owner of A naming clinic B gets NULL (another clinic)');
select is(pg_temp.a('101', $$select (select string_agg((m ->> 'full_name') || ':' || (m ->> 'status'), ',') from jsonb_array_elements(public.team_page('c1130000-0000-4000-8000-00000000000a') -> 'members') m)$$),
  'Synthetic Owner:active,Synthetic Admin One:active,Synthetic Doctor:active,Synthetic Reception:active,Synthetic Admin Two:suspended,Synthetic Nurse:suspended,Synthetic Dual:suspended',
  'A''s owners first then by role, suspended members last, the removed member not listed');
select is(pg_temp.a('101', $$select (select string_agg(coalesce(m ->> 'email', '-') || ':' || (m ->> 'last_sign_in_at' is not null)::text, ',') from jsonb_array_elements(public.team_page('c1130000-0000-4000-8000-00000000000a') -> 'members') m)$$),
  'c113-owner-a@example.test:true,c113-admin1-a@example.test:false,c113-doctor-a@example.test:true,c113-recep-a@example.test:false,c113-admin2-a@example.test:false,c113-nurse-a@example.test:false,c113-dual@example.test:false',
  'each member''s sign-in email and last sign-in');
select is(pg_temp.a('101', $$select (position('c113-removed-a' in t) = 0 and position('c113-owner-b' in t) = 0 and position('c113-pending-b' in t) = 0)::text from (select public.team_page('c1130000-0000-4000-8000-00000000000a')::text t) x$$),
  'true', 'no email of a removed member, of another clinic''s member or of another clinic''s invitation');
select is(pg_temp.a('102', $$select (select string_agg((i ->> 'invited_address') || ':' || (i ->> 'expired'), ',' order by i ->> 'invited_address') from jsonb_array_elements(public.team_page('c1130000-0000-4000-8000-00000000000a') -> 'invitations') i)
                                || '|' || (public.team_page('c1130000-0000-4000-8000-00000000000a') -> 'me' ->> 'role')$$),
  'c113-expired@example.test:true,c113-pending@example.test:false|owner', 'pending invitations with expiry; me = the caller (admin1, now an owner)');
select is(pg_temp.a('101', $$select (select count(*) from private.team_member_auth('c1130000-0000-4000-8000-00000000000b'))::text$$), '0',
  'the auth helper answers nothing for another clinic');

select * from finish();
rollback;
