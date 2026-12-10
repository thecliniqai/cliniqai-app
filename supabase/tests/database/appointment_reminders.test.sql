-- appointment_reminders.test.sql — V2-12A 12A-04 (migration 000162; P1-14, PO-8, D-5..D-8).
--   1. tracer: one booked visit 24 h after T0 (a 10:00 IST two days ahead) with reminder consent: the producer at T0 queues exactly one 24 h
--      reminder (five parameters, due at T0); a second run queues nothing; at T0 + 22 h the 2 h window is queued.
--   2. D-7 windows: private.reminder_due_at shifts a window inside quiet hours to their end (across midnight, Asia/Kolkata) and drops it
--      when that is less than 30 min before the appointment or not before the next window; the producer honours the shift and the drop.
--   3. governance at production: no consent -> skipped CONSENT_MISSING; opted out -> skipped OPTED_OUT; no usable mobile -> skipped
--      NO_MOBILE; never a queue row for a skipped reminder.
--   4. the send-time re-check (communication_queue_claim -> message_claim_check): reschedule -> the old reminder is cancelled VISIT_CHANGED
--      and the new time gets its own row; cancel and no-show -> cancelled VISIT_CHANGED; reminders switched off -> REMINDERS_OFF; an
--      unchanged visit's reminder is claimed; a sent queue row marks the reminder sent.
--   5. nothing for: a locked clinic, a clinic with reminders off, an appointment less than 30 min away, a window missed by more than
--      30 min, a visit booked after the window came due.
--   6. the template row, the grants (no tenant writes; the scan entry for service_role only) and the job schedule.
-- Concurrent producers (one row per window) are proven in tests/jobs/reminder-scan-db.spec.ts (two sessions; pgTAP runs in one).
-- The file rolls back. Synthetic data only (reserved 900001xxxx mobile numbers).
begin;
select plan(52);

-- Fixtures ------------------------------------------------------------------------------------------------------------------------------------
-- A: full clinic, Asia/Kolkata, default windows {24,2} and quiet hours 21:00-08:00. W: full clinic, windows {4,2}. L: locked. O: reminders off.
insert into auth.users (id, email) values
  ('c1624000-0000-4000-8000-000000000101', 'c162-owner-a@example.test'),
  ('c1624000-0000-4000-8000-000000000201', 'c162-owner-w@example.test'),
  ('c1624000-0000-4000-8000-000000000301', 'c162-owner-l@example.test'),
  ('c1624000-0000-4000-8000-000000000401', 'c162-owner-o@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1624000-0000-4000-8000-00000000000a', 'Synthetic 000162 Clinic A', 'Asia/Kolkata'),
  ('c1624000-0000-4000-8000-00000000000b', 'Synthetic 000162 Clinic W', 'Asia/Kolkata'),
  ('c1624000-0000-4000-8000-00000000000c', 'Synthetic 000162 Clinic L', 'Asia/Kolkata'),
  ('c1624000-0000-4000-8000-00000000000d', 'Synthetic 000162 Clinic O', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id::text like 'c1624000-%' and s.status = 'incomplete';
update public.tenant_subscriptions set status = 'expired', access_ends_at = now() - interval '1 day'
 where tenant_id = 'c1624000-0000-4000-8000-00000000000c';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1624000-0000-4000-8000-000000000101', 'c1624000-0000-4000-8000-00000000000a', 'owner', 'Asha Rao'),
  ('c1624000-0000-4000-8000-000000000201', 'c1624000-0000-4000-8000-00000000000b', 'owner', 'Dr. Vikram Iyer'),
  ('c1624000-0000-4000-8000-000000000301', 'c1624000-0000-4000-8000-00000000000c', 'owner', 'Synthetic Owner L'),
  ('c1624000-0000-4000-8000-000000000401', 'c1624000-0000-4000-8000-00000000000d', 'owner', 'Synthetic Owner O');
insert into public.tenant_messaging_config (tenant_id, reminder_windows_h, reminders_enabled) values
  ('c1624000-0000-4000-8000-00000000000b', '{4,2}', true),
  ('c1624000-0000-4000-8000-00000000000d', '{24,2}', false);

-- Patients: A1..A8 in clinic A (2 no consent, 3 opted out, 7 a landline, no usable mobile), W1, L1, O1.
insert into public.patients (id, tenant_id, full_name, phone, created_by, whatsapp_opt_out) values
  ('c1624000-0000-4000-8000-000000001001', 'c1624000-0000-4000-8000-00000000000a', 'Meera Synthetic Kapoor', '+919000016201', 'c1624000-0000-4000-8000-000000000101', false),
  ('c1624000-0000-4000-8000-000000001002', 'c1624000-0000-4000-8000-00000000000a', 'Synthetic NoConsent', '+919000016202', 'c1624000-0000-4000-8000-000000000101', false),
  ('c1624000-0000-4000-8000-000000001003', 'c1624000-0000-4000-8000-00000000000a', 'Synthetic OptOut', '+919000016203', 'c1624000-0000-4000-8000-000000000101', true),
  ('c1624000-0000-4000-8000-000000001004', 'c1624000-0000-4000-8000-00000000000a', 'Synthetic Cancel', '+919000016204', 'c1624000-0000-4000-8000-000000000101', false),
  ('c1624000-0000-4000-8000-000000001005', 'c1624000-0000-4000-8000-00000000000a', 'Synthetic NoShow', '+919000016205', 'c1624000-0000-4000-8000-000000000101', false),
  ('c1624000-0000-4000-8000-000000001006', 'c1624000-0000-4000-8000-00000000000a', 'Synthetic Quiet', '+919000016206', 'c1624000-0000-4000-8000-000000000101', false),
  ('c1624000-0000-4000-8000-000000001007', 'c1624000-0000-4000-8000-00000000000a', 'Synthetic NoMobile', '+914022334455', 'c1624000-0000-4000-8000-000000000101', false),
  ('c1624000-0000-4000-8000-000000001008', 'c1624000-0000-4000-8000-00000000000a', 'Synthetic Late', '+919000016208', 'c1624000-0000-4000-8000-000000000101', false),
  ('c1624000-0000-4000-8000-000000002001', 'c1624000-0000-4000-8000-00000000000b', 'Synthetic W', '+919000016211', 'c1624000-0000-4000-8000-000000000201', false),
  ('c1624000-0000-4000-8000-000000003001', 'c1624000-0000-4000-8000-00000000000c', 'Synthetic L', '+919000016212', 'c1624000-0000-4000-8000-000000000301', false),
  ('c1624000-0000-4000-8000-000000004001', 'c1624000-0000-4000-8000-00000000000d', 'Synthetic O', '+919000016213', 'c1624000-0000-4000-8000-000000000401', false);
-- Everyone except A2 agreed to WhatsApp reminders (D-5).
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence)
select p.tenant_id, p.id, 'appointment_communications', 'granted', m.user_id, 'staff_attestation'
  from public.patients p join public.memberships m on m.tenant_id = p.tenant_id and m.role = 'owner'
 where p.id::text like 'c1624000-%' and p.id <> 'c1624000-0000-4000-8000-000000001002';

-- T0: 10:00 IST two days from now, so every time below is in the future (created_at = now() precedes every window).
create function pg_temp.t(p_offset interval) returns timestamptz language sql stable as $f$
  select (((now() at time zone 'Asia/Kolkata')::date + 2 + time '10:00') at time zone 'Asia/Kolkata') + p_offset
$f$;
-- Local wall time D0 (the T0 date) + p_days at p_time, IST.
create function pg_temp.ist(p_days int, p_time time) returns timestamptz language sql stable as $f$
  select (((now() at time zone 'Asia/Kolkata')::date + 2 + p_days) + p_time) at time zone 'Asia/Kolkata'
$f$;
create function pg_temp.visit(p_id text, p_tenant text, p_patient text, p_doctor text, p_at timestamptz) returns void language sql as $f$
  insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, created_by)
  values (p_id::uuid, p_tenant::uuid, p_patient::uuid, p_doctor::uuid, 'scheduled', 'booked', p_at, true, p_doctor::uuid)
$f$;
create function pg_temp.produce(p_at timestamptz) returns jsonb language sql as $f$
  select private.produce_appointment_reminders(p_at, 200)
$f$;
-- The reminder rows of a visit: 'window|status|reason' in window order (desc), then appointment time.
create function pg_temp.rows(p_visit text) returns text[] language sql stable as $f$
  select coalesce(array_agg(r.window_h || '|' || r.status || '|' || coalesce(r.reason, '-') order by r.scheduled_at, r.window_h desc), '{}')
    from public.appointment_reminders r where r.visit_id = p_visit::uuid
$f$;
create function pg_temp.queue_of(p_visit text, p_window int) returns uuid language sql stable as $f$
  select r.queue_id from public.appointment_reminders r where r.visit_id = p_visit::uuid and r.window_h = p_window
   order by r.created_at desc, r.scheduled_at desc limit 1
$f$;
-- Makes a queue row due and claims it: '<claimed status or none>|<row status>:<error>'.
create function pg_temp.claim(p_queue uuid) returns text language plpgsql as $f$
declare
  v_claimed text;
  v_row text;
  v_qs time;
  v_qe time;
begin
  -- V2-12B forward-fix (CI 46281846299): the claim runs at the wall clock, so between 21:00 and 08:00 IST the default quiet hours deferred it
  -- and these send-time cases failed by time of day. The clinic's quiet hours are off for the claim only (start = end), then put back.
  select c.quiet_hours_start, c.quiet_hours_end into v_qs, v_qe
    from public.tenant_messaging_config c where c.tenant_id = (select q.tenant_id from public.communication_queue q where q.id = p_queue);
  insert into public.tenant_messaging_config (tenant_id, quiet_hours_start, quiet_hours_end)
  select q.tenant_id, time '00:00', time '00:00' from public.communication_queue q where q.id = p_queue
  on conflict (tenant_id) do update set quiet_hours_start = time '00:00', quiet_hours_end = time '00:00';
  update public.communication_queue set next_retry_at = now() - interval '1 minute' where id = p_queue;
  select c.status into v_claimed from public.communication_queue_claim(p_queue) c;
  select q.status || ':' || coalesce(q.error_message, '-') into v_row from public.communication_queue q where q.id = p_queue;
  if v_qs is null then
    delete from public.tenant_messaging_config c where c.tenant_id = (select q.tenant_id from public.communication_queue q where q.id = p_queue);
  else
    update public.tenant_messaging_config c set quiet_hours_start = v_qs, quiet_hours_end = v_qe
     where c.tenant_id = (select q.tenant_id from public.communication_queue q where q.id = p_queue);
  end if;
  return coalesce(v_claimed, 'none') || '|' || v_row;
end;
$f$;

-- 1. Tracer --------------------------------------------------------------------------------------------------------------------------------
select pg_temp.visit('c1624000-0000-4000-8000-00000000a001', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001001',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('24 hours'));
select pg_temp.produce(pg_temp.t('0'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a001'), array['24|queued|-'],
  'tracer: at T0 the visit at T0 + 24 h gets exactly one 24 h reminder, queued');
select is((select count(*)::int from public.communication_queue q where q.appointment_id = 'c1624000-0000-4000-8000-00000000a001'
             and q.message_type = 'appointment_reminder'), 1, 'tracer: one queue row for it');
select is((select q.next_retry_at from public.communication_queue q where q.id = pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24)),
  pg_temp.t('0'), 'the queue row is due at the window''s send time');
select is((select (select array_agg(k order by k) from jsonb_object_keys(q.template_params) k) from public.communication_queue q
            where q.id = pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24)),
  array['appointment_date', 'appointment_time', 'clinic_name', 'doctor_name', 'patient_name'], 'exactly the template''s five parameters');
select is((select q.template_params from public.communication_queue q where q.id = pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24))
            - 'appointment_date',
  '{"patient_name": "Meera", "clinic_name": "Synthetic 000162 Clinic A", "appointment_time": "10:00 am", "doctor_name": "Dr. Asha Rao"}'::jsonb,
  'first name, clinic name, local time and the doctor''s display name');
select is((select q.template_params ->> 'appointment_date' from public.communication_queue q
            where q.id = pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24)),
  to_char(pg_temp.t('24 hours') at time zone 'Asia/Kolkata', 'FMDD Mon YYYY'), 'the local date of the appointment');
select is((select q.channel || '|' || q.template_id || '|' || q.dedupe_key from public.communication_queue q
            where q.id = pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24)),
  'whatsapp|appointment_reminder|reminder:' || (select r.id::text from public.appointment_reminders r
                                                 where r.visit_id = 'c1624000-0000-4000-8000-00000000a001'),
  'a WhatsApp appointment_reminder, deduped on the reminder id');
select pg_temp.produce(pg_temp.t('0'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a001'), array['24|queued|-'], 'tracer: a second scan at T0 queues nothing');
select pg_temp.produce(pg_temp.t('3 minutes'));
select is((select count(*)::int from public.communication_queue q where q.appointment_id = 'c1624000-0000-4000-8000-00000000a001'),
  1, 'a scan 3 min later (inside the 30 min lookback) queues nothing either: still one queue row');
select pg_temp.produce(pg_temp.t('22 hours'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a001'), array['24|queued|-', '2|queued|-'], 'at T0 + 22 h the 2 h window is queued');

-- 2. D-7 windows ---------------------------------------------------------------------------------------------------------------------------
select is(private.reminder_due_at(pg_temp.ist(1, '10:00'), 24, 2, 'Asia/Kolkata', true, '21:00', '08:00'), pg_temp.ist(0, '10:00'),
  'a window outside quiet hours is due at its nominal time');
select is(private.reminder_due_at(pg_temp.ist(1, '22:30'), 24, 2, 'Asia/Kolkata', true, '21:00', '08:00'), pg_temp.ist(1, '08:00'),
  'a 24 h window at 22:30 (inside 21:00-08:00) moves to 08:00 the next morning (across midnight)');
select is(private.reminder_due_at(pg_temp.ist(1, '09:00'), 2, null, 'Asia/Kolkata', true, '21:00', '08:00'), pg_temp.ist(1, '08:00'),
  'a 2 h window at 07:00 moves to 08:00 (still 1 h before the appointment)');
select is(private.reminder_due_at(pg_temp.ist(1, '08:15'), 2, null, 'Asia/Kolkata', true, '21:00', '08:00'), null::timestamptz,
  'dropped: moved to 08:00 it would be less than 30 min before an 08:15 appointment');
select is(private.reminder_due_at(pg_temp.ist(1, '09:00'), 4, 2, 'Asia/Kolkata', true, '21:00', '08:00'), null::timestamptz,
  'dropped: a 4 h window moved to 08:00 is not before the 2 h window (07:00)');
select is(private.reminder_due_at(pg_temp.ist(1, '09:00'), 4, 2, 'Asia/Kolkata', false, '21:00', '08:00'), pg_temp.ist(1, '05:00'),
  'quiet hours switched off: the nominal time');
select is(private.reminder_due_at(pg_temp.ist(1, '11:00'), 2, null, 'Asia/Kolkata', true, '13:00', '15:00'), pg_temp.ist(1, '09:00'),
  'a same-day quiet window (13:00-15:00) does not move a 09:00 send');
-- The producer: the quiet visit (A6) at D0+1 22:30: no 24 h reminder at its nominal 22:30, queued at 08:00; the W clinic's visit at
-- D0+1 09:00 with windows {4,2}: the 4 h window is dropped, the 2 h window is moved to 08:00.
select pg_temp.visit('c1624000-0000-4000-8000-00000000a006', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001006',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.ist(1, '22:30'));
select pg_temp.visit('c1624000-0000-4000-8000-00000000b001', 'c1624000-0000-4000-8000-00000000000b', 'c1624000-0000-4000-8000-000000002001',
                     'c1624000-0000-4000-8000-000000000201', pg_temp.ist(1, '09:00'));
select pg_temp.produce(pg_temp.ist(0, '22:30'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a006'), '{}'::text[], 'quiet-hours shift: nothing at the nominal 22:30');
select pg_temp.produce(pg_temp.ist(1, '05:00'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000b001'), '{}'::text[], 'quiet-hours drop: nothing at the 4 h window''s 05:00');
select pg_temp.produce(pg_temp.ist(1, '08:00'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a006'), array['24|queued|-'], 'quiet-hours shift: the 24 h reminder is queued at 08:00');
select is((select r.due_at from public.appointment_reminders r where r.visit_id = 'c1624000-0000-4000-8000-00000000a006'),
  pg_temp.ist(1, '08:00'), '... due at the end of quiet hours');
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000b001'), array['2|queued|-'],
  'windows {4,2}: the dropped 4 h window never comes; the 2 h window is queued at 08:00');
select is((select r.window_h from public.appointment_reminders r where r.visit_id = 'c1624000-0000-4000-8000-00000000b001'
             and r.due_at = pg_temp.ist(1, '08:00')), 2, '... at 08:00');

-- 3. Governance at production --------------------------------------------------------------------------------------------------------------
select pg_temp.visit('c1624000-0000-4000-8000-00000000a002', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001002',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('24 hours 10 minutes'));
select pg_temp.visit('c1624000-0000-4000-8000-00000000a003', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001003',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('24 hours 10 minutes'));
select pg_temp.visit('c1624000-0000-4000-8000-00000000a007', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001007',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('24 hours 10 minutes'));
select pg_temp.produce(pg_temp.t('10 minutes'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a002'), array['24|skipped|CONSENT_MISSING'],
  'no reminder consent -> skipped with CONSENT_MISSING (D-5)');
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a003'), array['24|skipped|OPTED_OUT'], 'opted out -> skipped with OPTED_OUT');
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a007'), array['24|skipped|NO_MOBILE'], 'no usable mobile -> skipped with NO_MOBILE');
select is((select count(*)::int from public.communication_queue q where q.appointment_id in
            ('c1624000-0000-4000-8000-00000000a002', 'c1624000-0000-4000-8000-00000000a003', 'c1624000-0000-4000-8000-00000000a007')),
  0, 'a skipped reminder has no queue row');
select pg_temp.produce(pg_temp.t('12 minutes'));
select is((select count(*)::int from public.appointment_reminders r where r.visit_id in
            ('c1624000-0000-4000-8000-00000000a002', 'c1624000-0000-4000-8000-00000000a003', 'c1624000-0000-4000-8000-00000000a007')),
  3, 'a skipped window is not tried again (still one row each)');

-- 4. The send-time re-check ------------------------------------------------------------------------------------------------------------------
-- Reschedule: A1's 24 h reminder was made for T0 + 24 h; the visit moves to T0 + 30 h.
update public.visits set scheduled_at = pg_temp.t('30 hours') where id = 'c1624000-0000-4000-8000-00000000a001';
select is(pg_temp.claim((select r.queue_id from public.appointment_reminders r
                          where r.visit_id = 'c1624000-0000-4000-8000-00000000a001' and r.window_h = 24)),
  'none|cancelled:governance:VISIT_CHANGED', 'reschedule: the old reminder''s queue row is cancelled at claim (VISIT_CHANGED)');
select is(pg_temp.claim((select r.queue_id from public.appointment_reminders r
                          where r.visit_id = 'c1624000-0000-4000-8000-00000000a001' and r.window_h = 2)),
  'none|cancelled:governance:VISIT_CHANGED', '... and so is the old 2 h one');
select pg_temp.produce(pg_temp.t('6 hours'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a001'),
  array['24|cancelled|VISIT_CHANGED', '2|cancelled|VISIT_CHANGED', '24|queued|-'],
  'reschedule: the old reminders are cancelled and the new time gets its own 24 h reminder');
select is(pg_temp.claim(pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24)), 'processing|processing:-',
  'the new time''s reminder passes the re-check and is claimed');
update public.communication_queue set status = 'sent', sent_at = now() where id = pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24);
select is((select r.status from public.appointment_reminders r where r.queue_id = pg_temp.queue_of('c1624000-0000-4000-8000-00000000a001', 24)),
  'sent', 'a sent queue row marks its reminder sent');

-- Cancel and no-show after the reminder was queued.
select pg_temp.visit('c1624000-0000-4000-8000-00000000a004', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001004',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('24 hours 20 minutes'));
select pg_temp.visit('c1624000-0000-4000-8000-00000000a005', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001005',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('24 hours 20 minutes'));
select pg_temp.produce(pg_temp.t('20 minutes'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a004') || pg_temp.rows('c1624000-0000-4000-8000-00000000a005'),
  array['24|queued|-', '24|queued|-'], 'two reminders queued for the cancel and no-show subjects');
update public.visits set status = 'cancelled' where id = 'c1624000-0000-4000-8000-00000000a004';
update public.visits set status = 'no_show' where id = 'c1624000-0000-4000-8000-00000000a005';
select is(pg_temp.claim(pg_temp.queue_of('c1624000-0000-4000-8000-00000000a004', 24)), 'none|cancelled:governance:VISIT_CHANGED',
  'cancelled visit -> the reminder is cancelled at send');
select is(pg_temp.claim(pg_temp.queue_of('c1624000-0000-4000-8000-00000000a005', 24)), 'none|cancelled:governance:VISIT_CHANGED',
  'no-show -> the reminder is cancelled at send');
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a004') || pg_temp.rows('c1624000-0000-4000-8000-00000000a005'),
  array['24|cancelled|VISIT_CHANGED', '24|cancelled|VISIT_CHANGED'], 'both reminder rows say cancelled VISIT_CHANGED');

-- Reminders switched off after queueing: the quiet visit's queued reminder is stopped at send.
insert into public.tenant_messaging_config (tenant_id, reminders_enabled) values ('c1624000-0000-4000-8000-00000000000a', false);
select is(pg_temp.claim(pg_temp.queue_of('c1624000-0000-4000-8000-00000000a006', 24)), 'none|cancelled:governance:REMINDERS_OFF',
  'reminders switched off -> a queued reminder is cancelled at send (REMINDERS_OFF)');
delete from public.tenant_messaging_config where tenant_id = 'c1624000-0000-4000-8000-00000000000a';

-- 5. Nothing produced -----------------------------------------------------------------------------------------------------------------------
select pg_temp.visit('c1624000-0000-4000-8000-00000000c001', 'c1624000-0000-4000-8000-00000000000c', 'c1624000-0000-4000-8000-000000003001',
                     'c1624000-0000-4000-8000-000000000301', pg_temp.t('24 hours 30 minutes'));
select pg_temp.visit('c1624000-0000-4000-8000-00000000d001', 'c1624000-0000-4000-8000-00000000000d', 'c1624000-0000-4000-8000-000000004001',
                     'c1624000-0000-4000-8000-000000000401', pg_temp.t('24 hours 30 minutes'));
select pg_temp.produce(pg_temp.t('30 minutes'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000c001'), '{}'::text[], 'a locked clinic gets no reminder and no row');
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000d001'), '{}'::text[], 'a clinic with reminders off gets none');
-- A8: an appointment 20 min after the scan (inside the 30 min floor, even with a 1 h window configured below).
update public.tenant_messaging_config set reminder_windows_h = '{1}' where tenant_id = 'c1624000-0000-4000-8000-00000000000b';
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1624000-0000-4000-8000-000000002002', 'c1624000-0000-4000-8000-00000000000b', 'Synthetic Soon', '+919000016214', 'c1624000-0000-4000-8000-000000000201');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence) values
  ('c1624000-0000-4000-8000-00000000000b', 'c1624000-0000-4000-8000-000000002002', 'appointment_communications', 'granted',
   'c1624000-0000-4000-8000-000000000201', 'staff_attestation');
select pg_temp.visit('c1624000-0000-4000-8000-00000000b002', 'c1624000-0000-4000-8000-00000000000b', 'c1624000-0000-4000-8000-000000002002',
                     'c1624000-0000-4000-8000-000000000201', pg_temp.t('1 day 2 hours 20 minutes'));
select pg_temp.produce(pg_temp.t('1 day 2 hours'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000b002'), '{}'::text[],
  'an appointment 20 min away gets nothing (the 30 min floor)');
-- A window missed by more than 30 min is not sent late.
select pg_temp.visit('c1624000-0000-4000-8000-00000000a008', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001008',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('24 hours 40 minutes'));
select pg_temp.produce(pg_temp.t('1 hour 20 minutes'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a008'), '{}'::text[], 'a window missed by 40 min is not sent late');
-- A visit booked after its window came due (created_at later than the send time).
update public.visits set created_at = pg_temp.t('1 hour 45 minutes'), scheduled_at = pg_temp.t('25 hours 40 minutes')
 where id = 'c1624000-0000-4000-8000-00000000a008';
select pg_temp.produce(pg_temp.t('1 hour 50 minutes'));
select is(pg_temp.rows('c1624000-0000-4000-8000-00000000a008'), '{}'::text[],
  'a visit booked after its window came due gets no reminder for it (the booking message just went)');

-- 6. Template, grants, schedule --------------------------------------------------------------------------------------------------------------
select is((select t.channel || '|' || array_to_string(t.params, ',') || '|' || cardinality(t.request_roles)
             from ops.message_templates t where t.template_id = 'appointment_reminder'),
  'whatsapp|patient_name,clinic_name,appointment_date,appointment_time,doctor_name|0',
  'the appointment_reminder template: five parameters in positional order, a system template (no requesting role)');
select ok(private.message_param_rules_valid((select t.params from ops.message_templates t where t.template_id = 'appointment_reminder'),
                                            (select t.param_rules from ops.message_templates t where t.template_id = 'appointment_reminder'), '{}'),
  'every parameter has a structured source and a max length (04 L-B)');
select ok(not has_table_privilege('authenticated', 'public.appointment_reminders', 'INSERT')
          and not has_table_privilege('authenticated', 'public.appointment_reminders', 'UPDATE')
          and not has_table_privilege('authenticated', 'public.appointment_reminders', 'DELETE')
          and has_table_privilege('authenticated', 'public.appointment_reminders', 'SELECT')
          and not has_table_privilege('anon', 'public.appointment_reminders', 'SELECT'),
  'members read reminders (RLS); no API role writes them');
select ok(has_function_privilege('service_role', 'public.reminder_scan_system(timestamptz, integer)', 'EXECUTE')
          and not has_function_privilege('authenticated', 'public.reminder_scan_system(timestamptz, integer)', 'EXECUTE')
          and not has_function_privilege('anon', 'public.reminder_scan_system(timestamptz, integer)', 'EXECUTE'),
  'the scan entry is for the service role only');
select is((select j.schedule || '|' || j.command from cron.job j where j.jobname = 'reminder-scan'),
  '*/5 * * * *|select ops.enqueue_reminder_scan()', 'pg_cron enqueues the scan every 5 minutes');
select is(ops.enqueue_reminder_scan(), ops.enqueue_reminder_scan(), 'two ticks in one 5-minute slot are one job (dedupe key)');
select matches((select j.dedupe_key from ops.jobs j where j.kind = 'reminder.scan' order by j.created_at desc limit 1),
  '^reminder-scan:[0-9]{8}T[0-9]{2}[0-5][05]$', 'the dedupe key names the 5-minute slot');


-- 7. CLQ-9 (000196): an outside-hours visit (not overbooked, its own marker) and an overbooked visit in the same slot get their reminders
--    exactly as a regular booking (the producer reads neither flag). 15:00 IST is outside the owner's default shifts on every day.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, created_by) values
  ('c1624000-0000-4000-8000-00000000c901', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001001',
   'c1624000-0000-4000-8000-000000000101', 'scheduled', 'booked', pg_temp.t('29 hours'), false, 'c1624000-0000-4000-8000-000000000101');
select pg_temp.visit('c1624000-0000-4000-8000-00000000c902', 'c1624000-0000-4000-8000-00000000000a', 'c1624000-0000-4000-8000-000000001006',
                     'c1624000-0000-4000-8000-000000000101', pg_temp.t('29 hours'));
select is((select string_agg(right(id::text, 4) || ':' || booked_outside_hours || ':' || is_overbooked, ',' order by id) from public.visits
            where id in ('c1624000-0000-4000-8000-00000000c901', 'c1624000-0000-4000-8000-00000000c902')),
  'c901:true:false,c902:true:true', 'CLQ-9 fixtures: both visits are outside the shifts; one holds the slot, one is overbooked');
select pg_temp.produce(pg_temp.t('5 hours'));
select is(array[pg_temp.rows('c1624000-0000-4000-8000-00000000c901'), pg_temp.rows('c1624000-0000-4000-8000-00000000c902')],
  array[array['24|queued|-'], array['24|queued|-']], 'CLQ-9: the outside-hours visit and the overbooked visit each get their own 24 h reminder, queued');

select * from finish();
rollback;
