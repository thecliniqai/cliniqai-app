-- clq19_multi_role.test.sql — CLQ-19 (more than one role per staff member), migration 000199_clq19_multi_role (expand).
-- PO decisions 2026-12-11: union permissions (D11), owner never combined and never granted by the editor or an invitation,
-- owner or admin edits roles (no re-auth step), at least one role, last-admin protection under a per-clinic lock, audit
-- staff.member.roles_changed (D8), memberships.role derived (D12).
--   1. schema: roles column, CHECKs (empty, NULL element, unknown, duplicate, owner combined), the sync trigger both ways,
--      no column grant on roles, invitations refuse owner for any writer;
--   2. union permissions: roles_have_permission = OR of role_has_permission for all 31 role sets; single-role members keep
--      exactly their old permissions; multi-role members get the union through has_permission, the clinician rule (G-9),
--      the doctor directory (session_bootstrap) and the role-addressed notification policies;
--   3. set_member_roles: refusals (anon, no staff:invite, removed, other clinic, forged tenant, owner in the set, owner target,
--      invalid sets, stale, suspended), admin edits incl. admin, audit, replay, no-op, last admin, future visits, the lock;
--   4. invitations with role lists: dedupe, replace, owner refused (both signatures), admin set still an owner's
--      invitation, consume gives every role (new and reactivated member), peek_invitation and team_page roles;
--   5. the catalogue scan: no function or policy decides a permission from a single stored role (fails on a new one).
-- Synthetic data only; the file rolls back.
begin;
select plan(111);

-- Fixtures ----------------------------------------------------------------------------------------------------------------
-- Clinic A: owner 101, admin 102, admin 103, admin+doctor 104, receptionist+nurse 105, doctor 106, nurse 107,
-- receptionist 108, removed doctor 109, suspended receptionist 110. Clinic B: owner 201, admin 301 (also receptionist in A).
-- Clinic C: owner 401, the only admin 402.
insert into auth.users (id, email, email_confirmed_at) values
  ('c1190000-0000-4000-8000-000000000101', 'c119-owner-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000102', 'c119-admin1-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000103', 'c119-admin2-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000104', 'c119-admindoc-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000105', 'c119-recnurse-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000106', 'c119-doctor-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000107', 'c119-nurse-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000108', 'c119-recep-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000109', 'c119-removed-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000110', 'c119-suspended-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000111', 'c119-new-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000201', 'c119-owner-b@example.test', now()),
  ('c1190000-0000-4000-8000-000000000301', 'c119-dual@example.test', now()),
  ('c1190000-0000-4000-8000-000000000401', 'c119-owner-c@example.test', now()),
  ('c1190000-0000-4000-8000-000000000402', 'c119-admin-c@example.test', now()),
  ('c1190000-0000-4000-8000-000000000112', 'c119-workdoc-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000113', 'c119-newowner-a@example.test', now()),
  ('c1190000-0000-4000-8000-000000000501', 'c119-owner-d@example.test', now()),
  ('c1190000-0000-4000-8000-000000000502', 'c119-suspended-d@example.test', now());
insert into public.tenants (id, name) values
  ('c1190000-0000-4000-8000-00000000000a', 'Synthetic CLQ-19 Clinic A'),
  ('c1190000-0000-4000-8000-00000000000b', 'Synthetic CLQ-19 Clinic B'),
  ('c1190000-0000-4000-8000-00000000000c', 'Synthetic CLQ-19 Clinic C'),
  ('c1190000-0000-4000-8000-00000000000d', 'Synthetic CLQ-19 Clinic D');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-00000000000b', 'c1190000-0000-4000-8000-00000000000c',
                      'c1190000-0000-4000-8000-00000000000d');
-- Single-role rows are written the legacy way (role only); the sync trigger fills roles.
insert into public.memberships (id, user_id, tenant_id, role, status, full_name) values
  ('c1190000-0000-4000-8000-00000000a101', 'c1190000-0000-4000-8000-000000000101', 'c1190000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner'),
  ('c1190000-0000-4000-8000-00000000a102', 'c1190000-0000-4000-8000-000000000102', 'c1190000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin One'),
  ('c1190000-0000-4000-8000-00000000a103', 'c1190000-0000-4000-8000-000000000103', 'c1190000-0000-4000-8000-00000000000a', 'admin', 'active', 'Synthetic Admin Two'),
  ('c1190000-0000-4000-8000-00000000a106', 'c1190000-0000-4000-8000-000000000106', 'c1190000-0000-4000-8000-00000000000a', 'doctor', 'active', 'Synthetic Doctor'),
  ('c1190000-0000-4000-8000-00000000a107', 'c1190000-0000-4000-8000-000000000107', 'c1190000-0000-4000-8000-00000000000a', 'nurse', 'active', 'Synthetic Nurse'),
  ('c1190000-0000-4000-8000-00000000a108', 'c1190000-0000-4000-8000-000000000108', 'c1190000-0000-4000-8000-00000000000a', 'receptionist', 'active', 'Synthetic Reception'),
  ('c1190000-0000-4000-8000-00000000a110', 'c1190000-0000-4000-8000-000000000110', 'c1190000-0000-4000-8000-00000000000a', 'receptionist', 'suspended', 'Synthetic Suspended'),
  ('c1190000-0000-4000-8000-00000000a301', 'c1190000-0000-4000-8000-000000000301', 'c1190000-0000-4000-8000-00000000000a', 'receptionist', 'active', 'Synthetic Dual A'),
  ('c1190000-0000-4000-8000-00000000b201', 'c1190000-0000-4000-8000-000000000201', 'c1190000-0000-4000-8000-00000000000b', 'owner', 'active', 'Synthetic Owner B'),
  ('c1190000-0000-4000-8000-00000000b301', 'c1190000-0000-4000-8000-000000000301', 'c1190000-0000-4000-8000-00000000000b', 'admin', 'active', 'Synthetic Dual B'),
  ('c1190000-0000-4000-8000-00000000c401', 'c1190000-0000-4000-8000-000000000401', 'c1190000-0000-4000-8000-00000000000c', 'owner', 'active', 'Synthetic Owner C'),
  ('c1190000-0000-4000-8000-00000000c402', 'c1190000-0000-4000-8000-000000000402', 'c1190000-0000-4000-8000-00000000000c', 'admin', 'active', 'Synthetic Admin C'),
  ('c1190000-0000-4000-8000-00000000a112', 'c1190000-0000-4000-8000-000000000112', 'c1190000-0000-4000-8000-00000000000a', 'doctor', 'active', 'Synthetic Busy Doctor'),
  ('c1190000-0000-4000-8000-00000000d501', 'c1190000-0000-4000-8000-000000000501', 'c1190000-0000-4000-8000-00000000000d', 'owner', 'active', 'Synthetic Owner D'),
  ('c1190000-0000-4000-8000-00000000d502', 'c1190000-0000-4000-8000-000000000502', 'c1190000-0000-4000-8000-00000000000d', 'nurse', 'suspended', 'Synthetic Suspended D');
-- Multi-role rows are written with roles (non-canonical order on purpose); the trigger derives role.
insert into public.memberships (id, user_id, tenant_id, roles, status, full_name) values
  ('c1190000-0000-4000-8000-00000000a104', 'c1190000-0000-4000-8000-000000000104', 'c1190000-0000-4000-8000-00000000000a', '{doctor,admin}', 'active', 'Synthetic Admin Doctor'),
  ('c1190000-0000-4000-8000-00000000a105', 'c1190000-0000-4000-8000-000000000105', 'c1190000-0000-4000-8000-00000000000a', '{receptionist,nurse}', 'active', 'Synthetic Front Nurse'),
  ('c1190000-0000-4000-8000-00000000a113', 'c1190000-0000-4000-8000-000000000113', 'c1190000-0000-4000-8000-00000000000a', '{doctor,admin}', 'active', 'Synthetic Next Owner');
insert into public.memberships (id, user_id, tenant_id, role, status, removed_at, full_name) values
  ('c1190000-0000-4000-8000-00000000a109', 'c1190000-0000-4000-8000-000000000109', 'c1190000-0000-4000-8000-00000000000a', 'doctor', 'removed', now(), 'Synthetic Removed');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1190000-0000-4000-8000-000000001001', 'c1190000-0000-4000-8000-00000000000a', 'Synthetic Patient A', '+919000001191', 'c1190000-0000-4000-8000-000000000101');
-- One upcoming booking with the admin+doctor (D6 count when doctor is removed).
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, estimated_duration_minutes, created_by)
values ('c1190000-0000-4000-8000-000000002001', 'c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-000000001001',
        'c1190000-0000-4000-8000-000000000104', 'scheduled', 'booked', date_trunc('hour', now()) + interval '3 days', 15,
        'c1190000-0000-4000-8000-000000000101');
-- D6 open work of doctor 112 (counted: 2201 today's booking whose time passed, 2202 in consultation since yesterday, 2203 today's
-- walk-in without a time, 2206 an upcoming booking; not counted: 2204 yesterday's booking left open, 2205 today's completed visit).
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, estimated_duration_minutes, created_by, created_at)
select v.id::uuid, 'c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-000000001001', 'c1190000-0000-4000-8000-000000000112',
       v.origin, v.status, v.at, 15, 'c1190000-0000-4000-8000-000000000101', coalesce(v.at, now())
  from (select (public.tenant_local_date('c1190000-0000-4000-8000-00000000000a', now())::timestamp at time zone 'Asia/Kolkata') as day0) d,
       lateral (values
         ('c1190000-0000-4000-8000-000000002201', 'scheduled', 'booked', d.day0),
         ('c1190000-0000-4000-8000-000000002202', 'scheduled', 'in_consultation', d.day0 - interval '1 day'),
         ('c1190000-0000-4000-8000-000000002203', 'walk_in', 'waiting', null::timestamptz),
         ('c1190000-0000-4000-8000-000000002204', 'scheduled', 'booked', d.day0 - interval '1 day' + interval '1 hour'),
         ('c1190000-0000-4000-8000-000000002205', 'scheduled', 'completed', d.day0 + interval '20 minutes'),
         ('c1190000-0000-4000-8000-000000002206', 'scheduled', 'booked', d.day0 + interval '2 days')) as v(id, origin, status, at);
insert into auth.sessions (id, user_id, created_at, updated_at, aal)
select ('c1190000-0000-4000-8000-0000000d0' || right(u.id::text, 3))::uuid, u.id, now(), now(), 'aal1'
  from auth.users u where u.email like 'c119-%@example.test';

-- Helpers -------------------------------------------------------------------------------------------------------------------
-- As p_user (anon when null) in clinic p_header: run p_sql (one value), KEEP its effects; 'denied:<msg>' (42501) or 'error:<sqlstate>:<msg>'.
create function pg_temp.exec_as(p_user uuid, p_header uuid, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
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
create function pg_temp.a(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('c1190000-0000-4000-8000-000000000' || p_user)::uuid, 'c1190000-0000-4000-8000-00000000000a', p_sql) $f$;
create function pg_temp.b(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('c1190000-0000-4000-8000-000000000' || p_user)::uuid, 'c1190000-0000-4000-8000-00000000000b', p_sql) $f$;
create function pg_temp.c(p_user text, p_sql text) returns text language sql as $f$
  select pg_temp.exec_as(('c1190000-0000-4000-8000-000000000' || p_user)::uuid, 'c1190000-0000-4000-8000-00000000000c', p_sql) $f$;
-- set_member_roles in clinic <p_clinic> on membership <p_member> (a1xx/b2xx/c4xx), request id e<p_req>.
create function pg_temp.setroles(p_user text, p_clinic text, p_member text, p_roles text, p_expected text, p_req text) returns text language sql as $f$
  select pg_temp.exec_as(('c1190000-0000-4000-8000-000000000' || p_user)::uuid, ('c1190000-0000-4000-8000-00000000000' || p_clinic)::uuid,
    format($q$select public.set_member_roles('c1190000-0000-4000-8000-00000000000%s', 'c1190000-0000-4000-8000-00000000%s', %L::text[], %L::text[], 'c1190000-0000-4000-8000-00000000e%s')::text$q$,
           p_clinic, p_member, p_roles, p_expected, p_req)) $f$;
create function pg_temp.roles_of(p_member text) returns text language sql as $f$
  select m.roles::text || ':' || m.role from public.memberships m where m.id = ('c1190000-0000-4000-8000-00000000' || p_member)::uuid $f$;
-- The member-set advisory lock of a clinic is held by this transaction.
create function pg_temp.member_set_locked(p_tenant uuid) returns boolean language sql as $f$
  with k as (select hashtextextended('clinicos.member_set:' || p_tenant::text, 0) as key)
  select exists (select 1 from pg_locks l, k
                  where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted
                    and l.classid = ((k.key >> 32) & 4294967295)::oid and l.objid = (k.key & 4294967295)::oid and l.objsubid = 1) $f$;

-- 1. Schema -----------------------------------------------------------------------------------------------------------------
select col_not_null('public', 'memberships', 'roles', 'memberships.roles is NOT NULL');
select col_not_null('public', 'invitations', 'roles', 'invitations.roles is NOT NULL');
select is(pg_temp.roles_of('a102'), '{admin}:admin', 'a legacy single-role insert gets roles = {role}');
select is(pg_temp.roles_of('a104'), '{admin,doctor}:admin', 'roles are stored in canonical order and role is the highest (admin over doctor)');
select is(pg_temp.roles_of('a105'), '{nurse,receptionist}:nurse', 'receptionist + nurse: role is nurse (the derived order)');
select throws_ok($$update public.memberships set roles = '{}' where id = 'c1190000-0000-4000-8000-00000000a108'$$, '23514', null, 'an empty role set is refused');
select throws_ok($$update public.memberships set roles = '{doctor,null}' where id = 'c1190000-0000-4000-8000-00000000a108'$$, '23514', null, 'a NULL role is refused');
select throws_ok($$update public.memberships set roles = '{doctor,chef}' where id = 'c1190000-0000-4000-8000-00000000a108'$$, '23514', null, 'an unknown role is refused');
select throws_ok($$update public.memberships set roles = '{doctor,doctor}' where id = 'c1190000-0000-4000-8000-00000000a108'$$, '23514', null, 'a duplicate role is refused');
select throws_ok($$update public.memberships set roles = '{owner,doctor}' where id = 'c1190000-0000-4000-8000-00000000a108'$$, '23514', null, 'owner combined with another role is refused');
select throws_ok($$update public.memberships set roles = '{owner,admin}' where id = 'c1190000-0000-4000-8000-00000000a108'$$, '23514', null, 'owner + admin is refused');
-- Sync both ways (on a scratch row, restored by the savepoint-free order: legacy write, then roles write back).
update public.memberships set role = 'doctor' where id = 'c1190000-0000-4000-8000-00000000a105';
select is(pg_temp.roles_of('a105'), '{doctor}:doctor', 'a legacy write of role alone sets roles to that one role');
update public.memberships set roles = '{receptionist,nurse}' where id = 'c1190000-0000-4000-8000-00000000a105';
select is(pg_temp.roles_of('a105'), '{nurse,receptionist}:nurse', 'a write of roles derives role');
select ok(not has_column_privilege('authenticated', 'public.memberships', 'roles', 'UPDATE')
          and not has_column_privilege('authenticated', 'public.memberships', 'roles', 'INSERT')
          and not has_column_privilege('anon', 'public.memberships', 'roles', 'UPDATE')
          and not has_column_privilege('authenticated', 'public.invitations', 'roles', 'UPDATE')
          and not has_column_privilege('authenticated', 'public.invitations', 'roles', 'INSERT'),
          'no API role may write memberships.roles or invitations.roles');
select matches(pg_temp.a('102', $$with u as (update public.memberships set roles = '{admin,doctor}' where id = 'c1190000-0000-4000-8000-00000000a102' returning 1) select count(*)::text from u$$),
               '^denied:', 'an admin cannot write their own roles directly (no column grant)');
select matches(pg_temp.a('102', $$with u as (update public.memberships set role = 'owner' where id = 'c1190000-0000-4000-8000-00000000a102' returning 1) select count(*)::text from u$$),
               '^denied:', 'nor the derived role');
select throws_ok($$insert into public.invitations (tenant_id, roles, invited_address, expires_at, created_by)
                   values ('c1190000-0000-4000-8000-00000000000a', '{owner}', 'c119-x@example.test', now() + interval '1 day', 'c1190000-0000-4000-8000-000000000101')$$,
                 'P0001', 'OWNER_VIA_TRANSFER', 'a new owner invitation is refused for any writer');
select throws_ok($$insert into public.invitations (tenant_id, role, invited_address, expires_at, created_by)
                   values ('c1190000-0000-4000-8000-00000000000a', 'owner', 'c119-x@example.test', now() + interval '1 day', 'c1190000-0000-4000-8000-000000000101')$$,
                 'P0001', 'OWNER_VIA_TRANSFER', 'also through the legacy role column');

-- 2. Union permissions ------------------------------------------------------------------------------------------------------
select is_empty($$
  with roles(r) as (values ('owner'), ('admin'), ('doctor'), ('nurse'), ('receptionist')),
       sets as (select array_agg(r order by r) as s from roles, generate_series(1, 31) g
                 where (g >> (array_position(array['owner','admin','doctor','nurse','receptionist'], r) - 1)) & 1 = 1 group by g)
  select s, k from sets, unnest(authz.permission_keys()) k
   where authz.roles_have_permission(s, k) is distinct from exists (select 1 from unnest(s) x where authz.role_has_permission(x, k))
$$, 'roles_have_permission is the OR of role_has_permission over every one of the 31 role sets and every key');
select ok(not authz.roles_have_permission('{}', 'clinic:view') and not authz.roles_have_permission(null, 'clinic:view'),
          'an empty or NULL set holds nothing');
-- Single-role members keep exactly their permissions (has_permission in their active clinic = the role's CASE).
create function pg_temp.perm_mismatches(p_user text) returns setof text language plpgsql as $f$
declare k text; v_got text; v_role text;
begin
  select m.role into v_role from public.memberships m where m.user_id = ('c1190000-0000-4000-8000-000000000' || p_user)::uuid
     and m.tenant_id = 'c1190000-0000-4000-8000-00000000000a';
  foreach k in array authz.permission_keys() loop
    v_got := pg_temp.a(p_user, format($q$select public.has_permission('c1190000-0000-4000-8000-00000000000a', %L)::text$q$, k));
    if v_got is distinct from authz.role_has_permission(v_role, k)::text then
      return next p_user || ':' || k || ':' || coalesce(v_got, 'null');
    end if;
  end loop;
end;
$f$;
select is_empty($$ select * from pg_temp.perm_mismatches('101') union all select * from pg_temp.perm_mismatches('102')
                   union all select * from pg_temp.perm_mismatches('106') union all select * from pg_temp.perm_mismatches('107')
                   union all select * from pg_temp.perm_mismatches('108') $$,
  'single-role members (owner, admin, doctor, nurse, receptionist) keep exactly their role''s permissions');
select is(pg_temp.a('104', $$select string_agg(k || '=' || public.has_permission('c1190000-0000-4000-8000-00000000000a', k)::text, ',' order by k)
                             from unnest(array['consultations:edit', 'prescriptions:edit', 'staff:invite', 'billing:refund', 'exports:create', 'privacy:decide']) k$$),
          'billing:refund=true,consultations:edit=true,exports:create=false,prescriptions:edit=true,privacy:decide=false,staff:invite=true',
          'admin + doctor: the union (clinical from doctor, staff and refunds from admin), never an owner-only key');
select is(pg_temp.a('105', $$select string_agg(k || '=' || public.has_permission('c1190000-0000-4000-8000-00000000000a', k)::text, ',' order by k)
                             from unnest(array['billing:collect', 'vitals:edit', 'consultations:view', 'consultations:edit', 'staff:invite']) k$$),
          'billing:collect=true,consultations:edit=false,consultations:view=true,staff:invite=false,vitals:edit=true',
          'receptionist + nurse: billing from reception, vitals and notes view from nurse, no consultation edit');
select is(pg_temp.a('104', $$select count(*)::text from authz.tenant_ids_with('consultations:edit')$$), '1',
          'tenant_ids_with (every RLS policy) admits the admin + doctor for a clinical key');
select is(pg_temp.a('102', $$select count(*)::text from authz.tenant_ids_with('consultations:view')$$), '0',
          'and still refuses the admin alone');
-- The clinician rule (G-9): the admin + doctor has bookable hours; the admin alone has none.
select ok((pg_temp.a('108', format($q$select count(*)::text from public.available_slots('c1190000-0000-4000-8000-000000000104', %L::date)$q$,
             current_date + (8 - extract(isodow from current_date))::int)))::int > 0,
          'available_slots: an admin + doctor is a clinician (G-9) with slots');
select is(pg_temp.a('108', format($q$select count(*)::text from public.available_slots('c1190000-0000-4000-8000-000000000102', %L::date)$q$,
             current_date + (8 - extract(isodow from current_date))::int)), '0',
          'available_slots: an admin alone is not a clinician');
-- The doctor directory: holds doctor, or the practising owner (unchanged); not the admin alone.
select is(pg_temp.a('108', $$select string_agg(d ->> 'id', ',' order by d ->> 'id') from jsonb_array_elements(public.session_bootstrap('c1190000-0000-4000-8000-00000000000a') -> 'doctors') d$$),
          'c1190000-0000-4000-8000-000000000101,c1190000-0000-4000-8000-000000000104,c1190000-0000-4000-8000-000000000106,c1190000-0000-4000-8000-000000000112,c1190000-0000-4000-8000-000000000113',
          'session_bootstrap doctors: the practising owner, the admin + doctor and the doctor; not the admins, nurses or receptionists');
select is(pg_temp.a('105', $$select (public.session_bootstrap('c1190000-0000-4000-8000-00000000000a') -> 'roles')::text$$),
          '["nurse", "receptionist"]', 'session_bootstrap returns the caller''s roles');
update public.tenants set owner_is_practicing_doctor = false where id = 'c1190000-0000-4000-8000-00000000000a';
select is(pg_temp.a('108', $$select string_agg(d ->> 'id', ',' order by d ->> 'id') from jsonb_array_elements(public.session_bootstrap('c1190000-0000-4000-8000-00000000000a') -> 'doctors') d$$),
          'c1190000-0000-4000-8000-000000000104,c1190000-0000-4000-8000-000000000106,c1190000-0000-4000-8000-000000000112,c1190000-0000-4000-8000-000000000113',
          'the owner-is-practising setting keeps working exactly as before (off: the owner leaves the list)');
update public.tenants set owner_is_practicing_doctor = true where id = 'c1190000-0000-4000-8000-00000000000a';
-- Role-addressed notifications reach a member holding the role among theirs.
insert into public.in_app_notifications (tenant_id, recipient_role, category, event_type, title, message) values
  ('c1190000-0000-4000-8000-00000000000a', 'nurse', 'queue', 'clq19.synthetic', 'Synthetic nurse note', 'Synthetic'),
  ('c1190000-0000-4000-8000-00000000000a', 'doctor', 'queue', 'clq19.synthetic', 'Synthetic doctor note', 'Synthetic');
select is(pg_temp.a('105', $$select string_agg(n.recipient_role, ',' order by n.recipient_role) from public.in_app_notifications n where n.event_type = 'clq19.synthetic'$$),
          'nurse', 'receptionist + nurse reads the nurse notification (and not the doctor one)');
select is(pg_temp.a('104', $$select string_agg(n.recipient_role, ',' order by n.recipient_role) from public.in_app_notifications n where n.event_type = 'clq19.synthetic'$$),
          'doctor', 'admin + doctor reads the doctor notification');
select is(pg_temp.a('108', $$select count(*)::text from public.in_app_notifications n where n.event_type = 'clq19.synthetic'$$),
          '0', 'a receptionist alone reads neither');
select is(pg_temp.a('105', $$with u as (update public.in_app_notifications n set is_read = true where n.event_type = 'clq19.synthetic' returning n.recipient_role) select string_agg(recipient_role, ',') from u$$),
          'nurse', 'and marks only the nurse one read');

-- 3. set_member_roles ---------------------------------------------------------------------------------------------------------
select ok(not has_function_privilege('anon', 'public.set_member_roles(uuid, uuid, text[], text[], uuid)', 'EXECUTE')
          and has_function_privilege('authenticated', 'public.set_member_roles(uuid, uuid, text[], text[], uuid)', 'EXECUTE')
          and not has_function_privilege('service_role', 'public.set_member_roles(uuid, uuid, text[], text[], uuid)', 'EXECUTE'),
          'set_member_roles: EXECUTE for authenticated only');
select is((select p.prosecdef and 'lock_timeout=2s' = any (p.proconfig) and 'search_path=""' = any (p.proconfig)
             from pg_proc p where p.oid = 'public.set_member_roles(uuid, uuid, text[], text[], uuid)'::regprocedure), true,
          'set_member_roles: SECURITY DEFINER, pinned search_path, lock_timeout 2s');
select matches(pg_temp.setroles('106', 'a', 'a108', '{receptionist,nurse}', '{receptionist}', '001'), '^denied:FORBIDDEN', 'a doctor cannot change roles');
select matches(pg_temp.setroles('105', 'a', 'a108', '{receptionist,nurse}', '{receptionist}', '002'), '^denied:FORBIDDEN', 'receptionist + nurse cannot change roles');
select matches(pg_temp.setroles('104', 'a', 'a104', '{admin,doctor,nurse}', '{admin,doctor}', '003'), '"changed": true', 'an admin + doctor (admin) may change roles, their own included');
select matches(pg_temp.setroles('109', 'a', 'a108', '{receptionist,nurse}', '{receptionist}', '004'), '^error:P0002:MEMBER_NOT_FOUND', 'a removed member cannot change roles');
select matches(pg_temp.exec_as(null, 'c1190000-0000-4000-8000-00000000000a',
          $$select public.set_member_roles('c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-00000000a108', '{nurse}', '{receptionist}', 'c1190000-0000-4000-8000-00000000e005')::text$$),
          '^denied:', 'anon is refused');
-- Cross-tenant: the admin of clinic B acting in B cannot reach a clinic A membership; acting in A they are a receptionist.
select matches(pg_temp.setroles('301', 'b', 'a108', '{receptionist,nurse}', '{receptionist}', '006'), '^error:P0002:MEMBER_NOT_FOUND', 'another clinic''s membership is not found (admin of B, acting in B)');
select matches(pg_temp.exec_as('c1190000-0000-4000-8000-000000000301', 'c1190000-0000-4000-8000-00000000000b',
          $$select public.set_member_roles('c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-00000000a108', '{nurse}', '{receptionist}', 'c1190000-0000-4000-8000-00000000e007')::text$$),
          '^error:P0002:MEMBER_NOT_FOUND', 'a forged p_tenant_id (A while acting in B) is not found');
select matches(pg_temp.setroles('301', 'a', 'a108', '{receptionist,nurse}', '{receptionist}', '008'), '^denied:FORBIDDEN', 'the same user acting in A is a receptionist: refused');
select is(pg_temp.roles_of('a108'), '{receptionist}:receptionist', 'none of the refused calls changed anything');
-- Escalation and input refusals.
select matches(pg_temp.setroles('102', 'a', 'a102', '{owner}', '{admin}', '009'), '^error:P0001:OWNER_VIA_TRANSFER', 'an admin cannot make themself owner');
select matches(pg_temp.setroles('102', 'a', 'a108', '{owner,doctor}', '{receptionist}', '010'), '^error:P0001:OWNER_VIA_TRANSFER', 'owner is never grantable here');
select matches(pg_temp.setroles('102', 'a', 'a101', '{admin}', '{owner}', '011'), '^error:P0001:OWNER_VIA_TRANSFER', 'an admin cannot edit the owner''s roles');
select matches(pg_temp.setroles('101', 'a', 'a101', '{owner,doctor}', '{owner}', '012'), '^error:P0001:OWNER_VIA_TRANSFER', 'the owner cannot combine owner with another role here');
select matches(pg_temp.setroles('102', 'a', 'a108', '{}', '{receptionist}', '013'), '^error:P0001:INPUT_INVALID', 'an empty set is refused (at least one role)');
select matches(pg_temp.setroles('102', 'a', 'a108', '{nurse,nurse}', '{receptionist}', '014'), '^error:P0001:INPUT_INVALID', 'a duplicate is refused');
select matches(pg_temp.setroles('102', 'a', 'a108', '{nurse,chef}', '{receptionist}', '015'), '^error:P0001:INPUT_INVALID', 'an unknown role is refused');
select matches(pg_temp.setroles('102', 'a', 'a108', '{nurse}', null, '016'), '^error:P0001:INPUT_INVALID', 'the expected set is required');
select matches(pg_temp.setroles('102', 'a', 'a108', '{nurse}', '{doctor}', '017'), '^error:P0001:STALE_ROLES', 'a stale expected set is refused (another device changed it)');
select matches(pg_temp.setroles('102', 'a', 'a110', '{nurse}', '{receptionist}', '018'), '^error:P0001:MEMBER_NOT_ACTIVE', 'a suspended member''s roles are not edited');
select matches(pg_temp.setroles('102', 'a', 'a109', '{nurse}', '{doctor}', '019'), '^error:P0001:MEMBER_NOT_ACTIVE', 'nor a removed member''s');
-- The change itself.
select is((pg_temp.setroles('102', 'a', 'a108', '{nurse,doctor,receptionist}', '{receptionist}', '020')::jsonb - 'replayed' - 'versions'),
          jsonb_build_object('membership_id', 'c1190000-0000-4000-8000-00000000a108', 'user_id', 'c1190000-0000-4000-8000-000000000108',
                             'roles', '["doctor", "nurse", "receptionist"]'::jsonb, 'role', 'doctor', 'added', '["doctor", "nurse"]'::jsonb,
                             'removed', '[]'::jsonb, 'future_visits', 0, 'changed', true),
          'an admin adds doctor and nurse to a receptionist: the answer names the new set, the derived role and the delta');
select is(pg_temp.roles_of('a108'), '{doctor,nurse,receptionist}:doctor', 'the row holds the canonical set');
select is(pg_temp.a('108', $$select public.has_permission('c1190000-0000-4000-8000-00000000000a', 'consultations:edit')::text$$), 'true',
          'the new role applies on the very next request (D7)');
select is((select a.actor_role || '|' || a.actor_id::text || '|' || (a.metadata - 'actor_roles')::text from public.audit_logs a
            where a.action = 'staff.member.roles_changed' and a.entity_id = 'c1190000-0000-4000-8000-00000000a108'),
          'admin|c1190000-0000-4000-8000-000000000102|' || jsonb_build_object('added', '["doctor", "nurse"]'::jsonb, 'removed', '[]'::jsonb,
            'to_roles', '["doctor", "nurse", "receptionist"]'::jsonb, 'from_roles', '["receptionist"]'::jsonb,
            'target_user_id', 'c1190000-0000-4000-8000-000000000108')::text,
          'audit staff.member.roles_changed: actor, target, from, to, added, removed (D8)');
select is((pg_temp.setroles('102', 'a', 'a108', '{nurse,doctor,receptionist}', '{receptionist}', '020')::jsonb ->> 'replayed'), 'true',
          'the same request id replays the stored answer');
select is((pg_temp.setroles('102', 'a', 'a108', '{receptionist,doctor,nurse}', '{doctor,nurse,receptionist}', '021')::jsonb ->> 'changed'), 'false',
          'the same set again is a no-op');
select is((select count(*)::int from public.audit_logs a where a.action = 'staff.member.roles_changed' and a.entity_id = 'c1190000-0000-4000-8000-00000000a108'), 1,
          'neither the replay nor the no-op writes another audit row');
select is((select a.metadata -> 'actor_roles' from public.audit_logs a where a.action = 'staff.member.roles_changed'
            and a.entity_id = 'c1190000-0000-4000-8000-00000000a104'), '["admin", "doctor"]'::jsonb,
          'an actor with more than one role is named in full in the audit metadata (actor_roles)');
-- Admin grants (PO D4: owner or admin, no extra step).
select matches(pg_temp.setroles('102', 'a', 'a107', '{admin,nurse}', '{nurse}', '022'), '"changed": true', 'an admin may grant admin');
select matches(pg_temp.setroles('102', 'a', 'a103', '{doctor}', '{admin}', '023'), '"removed": \["admin"\]', 'an admin may remove admin from another admin');
-- D6: removing doctor counts the member's upcoming bookings (they stay booked).
select is((pg_temp.setroles('101', 'a', 'a104', '{admin,nurse}', '{admin,doctor,nurse}', '024')::jsonb ->> 'future_visits'), '1',
          'removing doctor answers the number of upcoming bookings');
select is((select v.status || ':' || v.doctor_id::text from public.visits v where v.id = 'c1190000-0000-4000-8000-000000002001'),
          'booked:c1190000-0000-4000-8000-000000000104', 'and the booking is left as it was');
-- Last admin: clinic C has one admin, who cannot remove their own admin role; the owner may.
select matches(pg_temp.setroles('402', 'c', 'c402', '{doctor}', '{admin}', '025'), '^error:P0001:LAST_ADMIN', 'the last admin cannot remove their own admin role');
select matches(pg_temp.setroles('402', 'c', 'c402', '{admin,doctor}', '{admin}', '026'), '"changed": true', 'but may add another role to themself');
select ok(pg_temp.member_set_locked('c1190000-0000-4000-8000-00000000000c'), 'the command took the clinic''s member-set lock (concurrent changes serialise)');
-- In clinic A admins remain (102, 107), so 102 may step down from admin.
select matches(pg_temp.setroles('102', 'a', 'a102', '{receptionist}', '{admin}', '027'), '"changed": true', 'an admin may remove their own admin role while another admin remains');
select matches(pg_temp.setroles('102', 'a', 'a102', '{admin}', '{receptionist}', '028'), '^denied:FORBIDDEN', 'and then has no staff:invite (the caller is re-read)');
-- Suspend and remove take the same lock.
select ok(not pg_temp.member_set_locked('c1190000-0000-4000-8000-00000000000b'), 'clinic B''s member-set lock is free before');
insert into public.memberships (id, user_id, tenant_id, role, status, full_name) values
  ('c1190000-0000-4000-8000-00000000b111', 'c1190000-0000-4000-8000-000000000111', 'c1190000-0000-4000-8000-00000000000b', 'nurse', 'active', 'Synthetic Nurse B');
select matches(pg_temp.b('201', $$select public.suspend_member('c1190000-0000-4000-8000-00000000000b', 'c1190000-0000-4000-8000-00000000b111', 'c1190000-0000-4000-8000-00000000e030')::text$$),
               '"status": "suspended"', 'suspend_member still works');
select ok(pg_temp.member_set_locked('c1190000-0000-4000-8000-00000000000b'), 'suspend_member takes the member-set lock');
-- remove_member / suspend_member read the caller's roles: an admin + doctor of A (role admin) is admitted.
select matches(pg_temp.a('104', $$select public.suspend_member('c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-00000000a106', 'c1190000-0000-4000-8000-00000000e031')::text$$),
               '"status": "suspended"', 'suspend_member admits a multi-role admin (union of staff:invite)');

-- 4. Invitations --------------------------------------------------------------------------------------------------------------
select is((pg_temp.a('101', $$select (public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv1@example.test', '{receptionist,nurse}'::text[]) - 'id' - 'expires_at')::text$$))::jsonb,
          '{"deduped": false, "role": "nurse", "roles": ["nurse", "receptionist"]}'::jsonb, 'invite with a role list: canonical set, derived role');
select is((pg_temp.a('101', $$select (public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv1@example.test', '{nurse,receptionist}'::text[]) ->> 'deduped')$$)),
          'true', 'the same set (any order) is deduped');
select is((pg_temp.a('104', $$select (public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv1@example.test', '{nurse,doctor}'::text[]) -> 'replaced_roles')::text$$))::jsonb,
          '["nurse", "receptionist"]'::jsonb, 'another set replaces the pending invitation (by an admin + doctor)');
select matches(pg_temp.a('101', $$select public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv2@example.test', '{owner}'::text[])::text$$),
               '^error:P0001:OWNER_VIA_TRANSFER', 'owner is refused in an invitation');
select matches(pg_temp.a('101', $$select public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv2@example.test', 'owner'::text)::text$$),
               '^error:P0001:OWNER_VIA_TRANSFER', 'also through the legacy single-role signature');
select matches(pg_temp.a('107', $$select public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv2@example.test', '{admin,doctor}'::text[])::text$$),
               '^denied:OWNER_REQUIRED', 'a set with admin stays an owner''s invitation (approved rule kept)');
select matches(pg_temp.a('101', $$select public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv2@example.test', '{}'::text[])::text$$),
               '^error:P0001:INPUT_INVALID', 'an empty set is refused');
select is((pg_temp.a('107', $$select (public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-inv3@example.test', 'doctor'::text) -> 'roles')::text$$))::jsonb,
          '["doctor"]'::jsonb, 'the legacy signature stores a one-role set');
-- Consume: a new member gets every role; a removed member invited back gets the new set.
update public.invitations set token_hash = repeat('a', 64)
 where tenant_id = 'c1190000-0000-4000-8000-00000000000a' and invited_address = 'c119-inv1@example.test' and revoked_at is null;
update auth.users set email = 'c119-inv1@example.test' where id = 'c1190000-0000-4000-8000-000000000111';
select is((select (public.peek_invitation(repeat('a', 64)) -> 'roles')::text)::jsonb, '["doctor", "nurse"]'::jsonb, 'peek_invitation names every role');
select lives_ok($$select private.invitation_consume('c1190000-0000-4000-8000-000000000111', repeat('a', 64), true, false)$$, 'the invitation is consumed');
select is((select m.roles::text || ':' || m.role from public.memberships m where m.user_id = 'c1190000-0000-4000-8000-000000000111'
            and m.tenant_id = 'c1190000-0000-4000-8000-00000000000a'), '{doctor,nurse}:doctor', 'the new member holds every invited role');
select ok(pg_temp.a('101', $$select public.invite_staff('c1190000-0000-4000-8000-00000000000a', 'c119-removed-a@example.test', '{nurse,receptionist}'::text[])::text$$) like '{%',
          'a removed member is invited back with two roles');
update public.invitations set token_hash = repeat('b', 64)
 where tenant_id = 'c1190000-0000-4000-8000-00000000000a' and invited_address = 'c119-removed-a@example.test' and revoked_at is null;
select lives_ok($$select private.invitation_consume('c1190000-0000-4000-8000-000000000109', repeat('b', 64), true, false)$$, 'the re-invitation is consumed');
select is(pg_temp.roles_of('a109'), '{nurse,receptionist}:nurse', 'the reactivated member holds the new set (not the old doctor role)');
-- team_page carries roles for members, invitations and me.
select is(pg_temp.a('101', $$select string_agg(m ->> 'id' || '=' || (m -> 'roles')::text, ';' order by m ->> 'id')
                               from jsonb_array_elements(public.team_page('c1190000-0000-4000-8000-00000000000a') -> 'members') m
                              where m ->> 'id' in ('c1190000-0000-4000-8000-00000000a104', 'c1190000-0000-4000-8000-00000000a105')$$),
          'c1190000-0000-4000-8000-00000000a104=["admin", "nurse"];c1190000-0000-4000-8000-00000000a105=["nurse", "receptionist"]',
          'team_page lists each member''s roles');
select is(pg_temp.a('104', $$select (public.team_page('c1190000-0000-4000-8000-00000000000a') -> 'me' -> 'roles')::text$$),
          '["admin", "nurse"]', 'team_page me carries the caller''s roles');
select is(pg_temp.a('101', $$select (i -> 'roles')::text from jsonb_array_elements(public.team_page('c1190000-0000-4000-8000-00000000000a') -> 'invitations') i
                              where i ->> 'invited_address' = 'c119-inv3@example.test'$$),
          '["doctor"]', 'team_page lists each pending invitation''s roles');

-- Review 2026-12-11 fixes.
-- (a) change_member_role is closed to every API role (it could collapse a set or mint a co-owner outside transfer_ownership).
select ok(not has_function_privilege('authenticated', 'public.change_member_role(uuid, text)', 'EXECUTE'), 'authenticated cannot execute change_member_role');
select ok(not has_function_privilege('anon', 'public.change_member_role(uuid, text)', 'EXECUTE'), 'anon cannot execute change_member_role');
select matches(pg_temp.a('101', $$select (public.change_member_role('c1190000-0000-4000-8000-00000000a112', 'owner')).role$$),
               '^denied:', 'an owner cannot mint a co-owner through change_member_role');
select is(pg_temp.roles_of('a112'), '{doctor}:doctor', 'and the doctor is unchanged');
-- (b) D6 open work: upcoming and today's open visits, today's walk-ins without a time, visits in consultation; team_page shows it.
select is(private.doctor_open_visits('c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-000000000112'), 4,
          'doctor_open_visits counts today''s passed bookings, visits in consultation, today''s walk-ins and upcoming bookings');
select is(pg_temp.a('101', $$select m ->> 'open_visits' from jsonb_array_elements(public.team_page('c1190000-0000-4000-8000-00000000000a') -> 'members') m
                              where m ->> 'id' = 'c1190000-0000-4000-8000-00000000a112'$$), '4', 'team_page carries a doctor''s open work');
select is(pg_temp.a('101', $$select public.team_page('c1190000-0000-4000-8000-00000000000a') ->> 'owner_practises'$$), 'true',
          'team_page carries the owner-practises setting');
select is((pg_temp.setroles('101', 'a', 'a112', '{nurse}', '{doctor}', '040')::jsonb ->> 'future_visits'), '4',
          'removing doctor answers the same count of open work');
-- (c) Make owner: an admin + doctor target ends as {owner} (an owner is never combined).
select matches(pg_temp.a('101', $$select public.transfer_ownership('c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-00000000a113', false, 'c1190000-0000-4000-8000-00000000e041')::text$$),
               '"role": "owner"', 'transfer_ownership to an admin + doctor');
select is(pg_temp.roles_of('a113'), '{owner}:owner', 'the new owner holds {owner} only');
-- (d) reactivate_member takes the member-set lock and reads the caller under it.
select ok(not pg_temp.member_set_locked('c1190000-0000-4000-8000-00000000000d'), 'clinic D''s member-set lock is free before');
select matches(pg_temp.exec_as('c1190000-0000-4000-8000-000000000501', 'c1190000-0000-4000-8000-00000000000d',
                 $$select public.reactivate_member('c1190000-0000-4000-8000-00000000000d', 'c1190000-0000-4000-8000-00000000d502', 'c1190000-0000-4000-8000-00000000e042')::text$$),
               '"status": "active"', 'reactivate_member still works');
select ok(pg_temp.member_set_locked('c1190000-0000-4000-8000-00000000000d'), 'reactivate_member takes the member-set lock');
select matches(pg_temp.a('102', $$select public.suspend_member('c1190000-0000-4000-8000-00000000000a', 'c1190000-0000-4000-8000-00000000a108', 'c1190000-0000-4000-8000-00000000e043')::text$$),
               '^denied:FORBIDDEN', 'suspend_member reads the caller''s roles again (a former admin is refused)');

-- 5. Catalogue scan (D12): no function or policy decides a permission from the single stored role. The patterns: a stored
-- role (variable or column) passed to role_has_permission; a role column/variable compared with a staff-role literal, an
-- IN list naming one, or `= ANY (...)`; and (policies) a role column compared with another role column. A new hit fails
-- here: use roles_have_permission(m.roles, ...), 'x' = ANY (m.roles) or m.roles && ARRAY[...].
-- Exempt: public.permission_matrix (expands the CASE for the five literal roles; not a member's role).
create function pg_temp.single_role_check(p_src text) returns boolean language sql immutable as $f$
  select p_src ~ 'role_has_permission\s*\(\s*(v_|[a-z_]+\.)'
      or p_src ~* '(\m[a-z_]+\.role|\mv_[a-z_]*role|\mrole)\s*(=|<>|!=|IS\s+(NOT\s+)?DISTINCT\s+FROM)\s*''(doctor|nurse|receptionist)'''
      or p_src ~* '''(doctor|nurse|receptionist)''\s*(=|<>|!=)\s*([a-z_]+\.role|v_[a-z_]*role)\M'
      or p_src ~* '(\m[a-z_]+\.role|\mv_[a-z_]*role|\mrole)\s*(NOT\s+)?IN\s*\([^)]*''(doctor|nurse|receptionist)'''
      or p_src ~* '(\m[a-z_]+\.role|\mv_[a-z_]*role|\mrole)\s*=\s*ANY\s*\('
      or p_src ~* '\m[a-z_]+\.role\s*=\s*[a-z_]+\.[a-z_]*role\M'
      or p_src ~* 'CASE\s+(\m[a-z_]+\.role|\mv_[a-z_]*role|\mrole)\s+WHEN\M'
$f$;
select ok(pg_temp.single_role_check('AND authz.role_has_permission(m.role, ''consultations:edit'')')
          and pg_temp.single_role_check('IF v_caller_role IS NULL OR NOT authz.role_has_permission(v_caller_role, ''staff:invite'')')
          and pg_temp.single_role_check('AND (d.role = ''doctor'' OR d.role = ''owner'')')
          and pg_temp.single_role_check('v_role IS DISTINCT FROM ''receptionist''')
          and pg_temp.single_role_check('m.role IN (''owner'', ''doctor'')')
          and pg_temp.single_role_check('m.role = ANY (v_template.request_roles)')
          and pg_temp.single_role_check('(m.role = in_app_notifications.recipient_role)')
          and pg_temp.single_role_check('CASE m.role WHEN ''doctor'' THEN true ELSE false END')
          and pg_temp.single_role_check('case v_caller_role when ''owner'' then 1 end')
          and not pg_temp.single_role_check('CASE WHEN ''doctor'' = ANY (m.roles) THEN 1 END')
          and not pg_temp.single_role_check('authz.roles_have_permission(m.roles, ''consultations:edit'')')
          and not pg_temp.single_role_check('''doctor'' = ANY (m.roles) OR (m.role = ''owner'' AND x)')
          and not pg_temp.single_role_check('m.role IN (''owner'', ''admin'')')
          and not pg_temp.single_role_check('p_role IN (''owner'', ''admin'', ''doctor'', ''receptionist'', ''nurse'')'),
          'the scan patterns catch every pre-CLQ-19 single-role form and pass the union forms');
select is_empty($$
  select n.nspname || '.' || p.proname
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'private', 'authz', 'billing_internal', 'ops', 'platform', 'api')
     and p.prokind in ('f', 'p') and p.prolang <> (select l.oid from pg_language l where l.lanname = 'c')
     and n.nspname || '.' || p.proname not in ('public.permission_matrix')
     and pg_temp.single_role_check(p.prosrc)
$$, 'no function decides a permission from the single stored role');
select is_empty($$
  select schemaname || '.' || tablename || '.' || policyname from pg_policies
   where pg_temp.single_role_check(coalesce(qual, '') || ' ' || coalesce(with_check, ''))
$$, 'no RLS policy decides a permission from the single stored role');

select * from finish();
rollback;
