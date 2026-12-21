-- clq16_reminder_lock.test.sql — CLQ-16 exact limit (migration 000200; PR-1 lane A2).
--   1. public.communication_queue_claim keeps its contract: SECURITY DEFINER, search_path '', lock_timeout 2s (000164 L-4, restated
--      because CREATE OR REPLACE resets SET options), service_role may execute it, anon and authenticated may not.
--   2. The per-clinic advisory lock is taken for appointment_reminder rows only: claiming a booking confirmation, or failing to claim
--      (the row is not due), takes no advisory lock; claiming a reminder takes exactly the clinic's key
--      hashtextextended('reminder_limit:' || tenant_id, 0); a reminder of another clinic takes that clinic's own key; a reminder refused
--      at the limit is cancelled QUOTA_EXCEEDED and adds no other key (the clinic's key is already held in this one transaction and
--      advisory locks are re-entrant, so taking it again cannot be seen here; the race spec covers the refusal under the lock).
-- The concurrency itself (20 parallel claims -> exactly 1, a waiting claim counts the committed one) is
-- tests/reminders/reminder-limit-race-db.spec.ts: pgTAP runs in one session. Synthetic data only; the file rolls back.
begin;
select plan(14);

-- Fixtures -------------------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('c1650000-0000-4000-8000-000000000101', 'clq16-lock-owner-a@example.test'),
  ('c1650000-0000-4000-8000-000000000201', 'clq16-lock-owner-b@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1650000-0000-4000-8000-00000000000a', 'Synthetic CLQ16 Lock Clinic A', 'Asia/Kolkata'),
  ('c1650000-0000-4000-8000-00000000000b', 'Synthetic CLQ16 Lock Clinic B', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1650000-0000-4000-8000-00000000000a', 'c1650000-0000-4000-8000-00000000000b');
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1650000-0000-4000-8000-000000000101', 'c1650000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1650000-0000-4000-8000-000000000201', 'c1650000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
-- Clinic A: limit 1, so its second reminder is refused at the limit. Clinic B: limit 5.
insert into public.tenant_messaging_config (tenant_id, monthly_quota, quiet_hours_enabled) values
  ('c1650000-0000-4000-8000-00000000000a', 1, false),
  ('c1650000-0000-4000-8000-00000000000b', 5, false);
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1650000-0000-4000-8000-000000001001', 'c1650000-0000-4000-8000-00000000000a', 'Synthetic Lock Patient A', '+919000016611', 'c1650000-0000-4000-8000-000000000101'),
  ('c1650000-0000-4000-8000-000000002001', 'c1650000-0000-4000-8000-00000000000b', 'Synthetic Lock Patient B', '+919000016612', 'c1650000-0000-4000-8000-000000000201');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence, recorded_at) values
  ('c1650000-0000-4000-8000-00000000000a', 'c1650000-0000-4000-8000-000000001001', 'appointment_communications', 'granted', 'c1650000-0000-4000-8000-000000000101', 'staff_attestation', now()),
  ('c1650000-0000-4000-8000-00000000000b', 'c1650000-0000-4000-8000-000000002001', 'appointment_communications', 'granted', 'c1650000-0000-4000-8000-000000000201', 'staff_attestation', now());

-- A due reminder (booked visit tomorrow + queue row + queued reminder) for a clinic; returns the queue id.
create function pg_temp.due_reminder(p_tenant uuid, p_patient uuid, p_doctor uuid, p_minutes integer) returns uuid language plpgsql as $f$
declare v_visit uuid; v_at timestamptz := date_trunc('minute', now()) + interval '1 day' + p_minutes * interval '1 minute'; v_q uuid;
begin
  insert into public.visits (tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, estimated_duration_minutes, created_by)
  values (p_tenant, p_patient, p_doctor, 'scheduled', 'booked', v_at, true, 15, p_doctor) returning id into v_visit;
  insert into public.communication_queue (tenant_id, patient_id, appointment_id, channel, message_type, template_id, status, next_retry_at)
  values (p_tenant, p_patient, v_visit, 'whatsapp', 'appointment_reminder', 'appointment_reminder', 'pending', now() - interval '1 second')
  returning id into v_q;
  insert into public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status, queue_id)
  values (p_tenant, v_visit, 24, v_at, now(), 'queued', v_q);
  return v_q;
end $f$;
-- The advisory locks this backend holds, as their bigint keys (classid = high 32 bits, objid = low 32 bits).
create function pg_temp.my_advisory_keys() returns bigint[] language sql as $f$
  select coalesce(array_agg(k order by k), '{}')
    from (select (l.classid::bigint << 32) | l.objid::bigint as k
            from pg_locks l where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.objsubid = 1) s
$f$;
create function pg_temp.key_of(p_tenant uuid) returns bigint language sql as $f$
  select hashtextextended('reminder_limit:' || p_tenant::text, 0)
$f$;
create function pg_temp.claimed(p_id uuid) returns integer language sql as $f$
  select count(*)::integer from public.communication_queue_claim(p_id)
$f$;

-- 1. Contract ----------------------------------------------------------------------------------------------------------------------------
select ok((select p.prosecdef from pg_proc p where p.oid = 'public.communication_queue_claim(uuid)'::regprocedure),
  'communication_queue_claim stays SECURITY DEFINER');
select is((select p.proconfig from pg_proc p where p.oid = 'public.communication_queue_claim(uuid)'::regprocedure),
  array['search_path=""', 'lock_timeout=2s'],
  'communication_queue_claim keeps search_path '''' and lock_timeout 2s (000164 L-4 restated)');
select ok(has_function_privilege('service_role', 'public.communication_queue_claim(uuid)', 'execute')
          and not has_function_privilege('anon', 'public.communication_queue_claim(uuid)', 'execute')
          and not has_function_privilege('authenticated', 'public.communication_queue_claim(uuid)', 'execute'),
  'service_role may execute communication_queue_claim; anon and authenticated may not (grants kept by CREATE OR REPLACE)');

-- 2. Reminders only ----------------------------------------------------------------------------------------------------------------------
-- A booking confirmation (staff-initiated) of clinic A: claimed, no advisory lock.
insert into public.communication_queue (id, tenant_id, patient_id, channel, message_type, template_id, status, next_retry_at) values
  ('c1650000-0000-4000-8000-00000000c001', 'c1650000-0000-4000-8000-00000000000a', 'c1650000-0000-4000-8000-000000001001',
   'whatsapp', 'appointment_booked', 'appointment_booked', 'pending', now() - interval '1 second');
select is(pg_temp.claimed('c1650000-0000-4000-8000-00000000c001'), 1, 'a booking confirmation is claimed');
select is(pg_temp.my_advisory_keys(), '{}'::bigint[], 'claiming a booking confirmation takes no advisory lock');

-- A reminder that is not due yet: not claimed, and no lock (the lock is taken only after the row is locked for a claim).
create temp table due_ids (tag text primary key, id uuid);
insert into due_ids values ('a1', pg_temp.due_reminder('c1650000-0000-4000-8000-00000000000a', 'c1650000-0000-4000-8000-000000001001', 'c1650000-0000-4000-8000-000000000101', 0));
update public.communication_queue set next_retry_at = now() + interval '1 hour' where id = (select id from due_ids where tag = 'a1');
select is(pg_temp.claimed((select id from due_ids where tag = 'a1')), 0, 'a reminder that is not due is not claimed');
select is(pg_temp.my_advisory_keys(), '{}'::bigint[], 'a claim that finds no claimable row takes no advisory lock');

-- Clinic A's reminder, now due: claimed, and exactly clinic A's key is held.
update public.communication_queue set next_retry_at = now() - interval '1 second' where id = (select id from due_ids where tag = 'a1');
select is(pg_temp.claimed((select id from due_ids where tag = 'a1')), 1, 'clinic A''s due reminder is claimed');
select is(pg_temp.my_advisory_keys(), array[pg_temp.key_of('c1650000-0000-4000-8000-00000000000a')],
  'claiming a reminder takes exactly the clinic''s key hashtextextended(''reminder_limit:'' || tenant_id, 0)');

-- Clinic B's reminder: its own key, alongside A's.
insert into due_ids values ('b1', pg_temp.due_reminder('c1650000-0000-4000-8000-00000000000b', 'c1650000-0000-4000-8000-000000002001', 'c1650000-0000-4000-8000-000000000201', 15));
select is(pg_temp.claimed((select id from due_ids where tag = 'b1')), 1, 'clinic B''s due reminder is claimed');
select is(pg_temp.my_advisory_keys(),
  (select array_agg(k order by k) from unnest(array[pg_temp.key_of('c1650000-0000-4000-8000-00000000000a'),
                                                    pg_temp.key_of('c1650000-0000-4000-8000-00000000000b')]) k),
  'another clinic''s reminder takes that clinic''s own key (two distinct keys held)');

-- Clinic A's second reminder: refused at the limit (1 in flight, limit 1); the refusal happened under the clinic's lock.
insert into due_ids values ('a2', pg_temp.due_reminder('c1650000-0000-4000-8000-00000000000a', 'c1650000-0000-4000-8000-000000001001', 'c1650000-0000-4000-8000-000000000101', 30));
select is(pg_temp.claimed((select id from due_ids where tag = 'a2')), 0, 'at the limit the next reminder of the clinic is not claimed');
select is((select q.status || '|' || q.error_message from public.communication_queue q where q.id = (select id from due_ids where tag = 'a2')),
  'cancelled|governance:QUOTA_EXCEEDED', 'it is cancelled QUOTA_EXCEEDED');
select is(pg_temp.my_advisory_keys(),
  (select array_agg(k order by k) from unnest(array[pg_temp.key_of('c1650000-0000-4000-8000-00000000000a'),
                                                    pg_temp.key_of('c1650000-0000-4000-8000-00000000000b')]) k),
  'the refused reminder takes no other key (still exactly the two clinic keys)');

select * from finish();
rollback;
