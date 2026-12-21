-- message_governance.test.sql — V2-12A 12A-03 (migration 000161; P1-13, D-3, D-5, D-6, D-8, 04 L-B).
--   1. private.message_governance: every reason (TYPE_UNKNOWN, CLINIC_LOCKED, PATIENT_RESTRICTED, OPTED_OUT, CONSENT_WITHDRAWN, CONSENT_MISSING,
--      QUOTA_EXCEEDED) and the QUIET_HOURS deferral; quiet hours across midnight in Asia/Kolkata and in America/New_York; staff-initiated
--      messages ignore quiet hours and the quota (D-6, D-8); in_app is not a patient message; the quota boundary (quota - 1 allows, quota stops).
--   2. at enqueue (private.enqueue_message_internal): a blocked message writes no row and returns {id: null, status: blocked, reason};
--      a deferred one is queued for the end of quiet hours.
--   3. at send (public.communication_queue_claim): a row queued before the change is cancelled with error_message governance:<REASON> and is
--      not returned; a quiet-hours row is deferred; an allowed row is claimed (processing).
--   4. the command steps: a blocked booking message leaves the booking command's result `enqueued: false` (no rollback).
--   5. template parameter rules (04 L-B): undeclared, over-long, link-in-a-name, malformed amount/link values are refused; the param_rules CHECK
--      refuses a request-callable template with a fixed_text parameter and rules that do not match params.
-- The file rolls back. Synthetic data only (reserved 900001xxxx mobile numbers).
begin;
select plan(56);

-- Fixtures ------------------------------------------------------------------------------------------------------------------------------------
-- A: full clinic, Asia/Kolkata, quota 2. N: full clinic, America/New_York. L: locked (expired) clinic.
insert into auth.users (id, email) values
  ('c1610000-0000-4000-8000-000000000101', 'c161-owner-a@example.test'),
  ('c1610000-0000-4000-8000-000000000102', 'c161-receptionist-a@example.test'),
  ('c1610000-0000-4000-8000-000000000201', 'c161-owner-n@example.test'),
  ('c1610000-0000-4000-8000-000000000301', 'c161-owner-l@example.test');
insert into public.tenants (id, name, timezone) values
  ('c1610000-0000-4000-8000-00000000000a', 'Synthetic 000161 Clinic A', 'Asia/Kolkata'),
  ('c1610000-0000-4000-8000-00000000000b', 'Synthetic 000161 Clinic N', 'America/New_York'),
  ('c1610000-0000-4000-8000-00000000000c', 'Synthetic 000161 Clinic L', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-00000000000b', 'c1610000-0000-4000-8000-00000000000c')
   and s.status = 'incomplete';
update public.tenant_subscriptions set status = 'expired', access_ends_at = now() - interval '1 day'
 where tenant_id = 'c1610000-0000-4000-8000-00000000000c';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1610000-0000-4000-8000-000000000101', 'c1610000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1610000-0000-4000-8000-000000000102', 'c1610000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1610000-0000-4000-8000-000000000201', 'c1610000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner N'),
  ('c1610000-0000-4000-8000-000000000301', 'c1610000-0000-4000-8000-00000000000c', 'owner', 'Synthetic Owner L');
insert into public.tenant_messaging_config (tenant_id, monthly_quota) values ('c1610000-0000-4000-8000-00000000000a', 2);

-- Patients of A: 1 plain, 2 opted out, 3 restricted, 4 erased, 5 withdrew document sharing, 6 granted reminders, 7 claim subject.
insert into public.patients (id, tenant_id, full_name, phone, created_by, whatsapp_opt_out, status, erased_at) values
  ('c1610000-0000-4000-8000-000000001001', 'c1610000-0000-4000-8000-00000000000a', 'Synthetic Plain', '+919000016101', 'c1610000-0000-4000-8000-000000000101', false, 'active', null),
  ('c1610000-0000-4000-8000-000000001002', 'c1610000-0000-4000-8000-00000000000a', 'Synthetic OptOut', '+919000016102', 'c1610000-0000-4000-8000-000000000101', true, 'active', null),
  ('c1610000-0000-4000-8000-000000001003', 'c1610000-0000-4000-8000-00000000000a', 'Synthetic Restricted', '+919000016103', 'c1610000-0000-4000-8000-000000000101', false, 'restricted', null),
  ('c1610000-0000-4000-8000-000000001004', 'c1610000-0000-4000-8000-00000000000a', 'Synthetic Erased', '+919000016104', 'c1610000-0000-4000-8000-000000000101', false, 'active', now()),
  ('c1610000-0000-4000-8000-000000001005', 'c1610000-0000-4000-8000-00000000000a', 'Synthetic Withdrawn', '+919000016105', 'c1610000-0000-4000-8000-000000000101', false, 'active', null),
  ('c1610000-0000-4000-8000-000000001006', 'c1610000-0000-4000-8000-00000000000a', 'Synthetic Granted', '+919000016106', 'c1610000-0000-4000-8000-000000000101', false, 'active', null),
  ('c1610000-0000-4000-8000-000000001007', 'c1610000-0000-4000-8000-00000000000a', 'Synthetic Claim', '+919000016107', 'c1610000-0000-4000-8000-000000000101', false, 'active', null),
  ('c1610000-0000-4000-8000-000000002001', 'c1610000-0000-4000-8000-00000000000b', 'Synthetic NY', '+919000016201', 'c1610000-0000-4000-8000-000000000201', false, 'active', null),
  ('c1610000-0000-4000-8000-000000003001', 'c1610000-0000-4000-8000-00000000000c', 'Synthetic Locked', '+919000016301', 'c1610000-0000-4000-8000-000000000301', false, 'active', null);
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence, recorded_at) values
  ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001005', 'document_sharing_via_link', 'withdrawn', 'c1610000-0000-4000-8000-000000000102', 'staff_attestation', now()),
  ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_communications', 'granted', 'c1610000-0000-4000-8000-000000000102', 'staff_attestation', now()),
  ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001007', 'appointment_communications', 'granted', 'c1610000-0000-4000-8000-000000000102', 'staff_attestation', now()),
  ('c1610000-0000-4000-8000-00000000000b', 'c1610000-0000-4000-8000-000000002001', 'appointment_communications', 'granted', 'c1610000-0000-4000-8000-000000000201', 'staff_attestation', now());

-- The automated reminder needs a template to be enqueued; 12A-04 ships the real row (then this insert does nothing).
insert into ops.message_templates (template_id, channel, params, param_rules)
values ('appointment_reminder', 'whatsapp', '{patient_name}', '{"patient_name": {"source": "patient_name", "max": 200}}')
on conflict (template_id) do nothing;

create function pg_temp.gov(p_tenant text, p_patient text, p_type text, p_channel text, p_at timestamptz) returns text
language sql as $f$
  select g.decision || ':' || coalesce(g.reason, '-')
    from private.message_governance(p_tenant::uuid, p_patient::uuid, null, p_type, p_channel, p_at) g
$f$;
create function pg_temp.gov_at(p_tenant text, p_patient text, p_type text, p_at timestamptz) returns timestamptz
language sql as $f$
  select g.send_at from private.message_governance(p_tenant::uuid, p_patient::uuid, null, p_type, 'whatsapp', p_at) g
$f$;
-- An enqueue through the internal writer: 'blocked:<REASON>' or 'queued'.
create function pg_temp.enq(p_tenant text, p_patient text, p_type text, p_channel text default 'whatsapp', p_at timestamptz default now(),
                            p_params jsonb default '{"patient_name": "Synthetic"}') returns jsonb
language sql as $f$
  select private.enqueue_message_internal(p_tenant::uuid, p_patient::uuid, null, p_channel, p_type, p_type, p_params, null, null, '{}'::jsonb,
                                          p_at, null, null)
$f$;
-- A row queued earlier (before the change under test), due now.
create function pg_temp.queued(p_id text, p_tenant text, p_patient text, p_type text) returns void language sql as $f$
  insert into public.communication_queue (id, tenant_id, patient_id, channel, message_type, template_id, template_params, recipient_phone,
                                          status, next_retry_at)
  values (p_id::uuid, p_tenant::uuid, p_patient::uuid, 'whatsapp', p_type, p_type,
          '{"patient_name": "Synthetic", "document_url": "https://app.example.test/r/synthetic-token"}', null, 'pending',
          now() - interval '1 minute')
$f$;
create function pg_temp.claim(p_id text) returns text language plpgsql as $f$
declare
  v_claimed text;
  v_row text;
begin
  select c.status into v_claimed from public.communication_queue_claim(p_id::uuid) c;
  select q.status || ':' || coalesce(q.error_message, '-') into v_row from public.communication_queue q where q.id = p_id::uuid;
  return coalesce(v_claimed, 'none') || '|' || v_row;
end;
$f$;

-- 1. The rule ---------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'prescription_ready', 'whatsapp', now()),
  'allow:-', 'a staff-initiated Rx link to a plain patient is allowed');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'marketing_blast', 'whatsapp', now()),
  'block:TYPE_UNKNOWN', 'a message type governance does not know is blocked');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000c', 'c1610000-0000-4000-8000-000000003001', 'appointment_booked', 'whatsapp', now()),
  'block:CLINIC_LOCKED', 'a locked clinic sends nothing');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001003', 'appointment_booked', 'whatsapp', now()),
  'block:PATIENT_RESTRICTED', 'a restricted patient gets nothing');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001004', 'appointment_booked', 'whatsapp', now()),
  'block:PATIENT_RESTRICTED', 'an erased patient gets nothing');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000b', 'c1610000-0000-4000-8000-000000001001', 'appointment_booked', 'whatsapp', now()),
  'block:PATIENT_RESTRICTED', 'a patient of another clinic reads as restricted (never messaged under this clinic)');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001002', 'prescription_ready', 'whatsapp', now()),
  'block:OPTED_OUT', 'an opted-out patient gets no WhatsApp');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001005', 'prescription_ready', 'whatsapp', now()),
  'block:CONSENT_WITHDRAWN', 'a withdrawn purpose blocks a staff-initiated message of that purpose');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001005', 'appointment_booked', 'whatsapp', now()),
  'allow:-', 'the withdrawal is per purpose: an appointment message still goes');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'appointment_reminder', 'whatsapp',
                      (date_trunc('day', now() at time zone 'Asia/Kolkata') + interval '12 hours') at time zone 'Asia/Kolkata'),
  'block:CONSENT_MISSING', 'an automated reminder needs a granted appointment_communications consent (D-5)');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', 'whatsapp',
                      (date_trunc('day', now() at time zone 'Asia/Kolkata') + interval '12 hours') at time zone 'Asia/Kolkata'),
  'allow:-', 'with the consent, a reminder at noon IST is allowed');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001002', 'appointment_booked', 'in_app', now()),
  'allow:-', 'an in-app note to staff is not a patient message');

-- Quiet hours (D-6): 21:00-08:00 in the clinic's zone, across midnight.
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', 'whatsapp', '2026-12-01 22:30+05:30'),
  'defer:QUIET_HOURS', '22:30 IST is inside quiet hours: the reminder is deferred');
select is(pg_temp.gov_at('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', '2026-12-01 22:30+05:30'),
  '2026-12-02 08:00+05:30'::timestamptz, '... to 08:00 IST the next day');
select is(pg_temp.gov_at('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', '2026-12-02 03:00+05:30'),
  '2026-12-02 08:00+05:30'::timestamptz, '03:00 IST (after midnight) is deferred to 08:00 the same day');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', 'whatsapp', '2026-12-01 20:59+05:30'),
  'allow:-', '20:59 IST is before quiet hours');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', 'whatsapp', '2026-12-02 08:00+05:30'),
  'allow:-', '08:00 IST is the end of quiet hours (allowed)');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'appointment_booked', 'whatsapp', '2026-12-01 23:30+05:30'),
  'allow:-', 'a staff-initiated booking confirmation at 23:30 IST goes now (D-6)');
select is(pg_temp.gov_at('c1610000-0000-4000-8000-00000000000b', 'c1610000-0000-4000-8000-000000002001', 'appointment_reminder',
                         '2026-12-01 23:00'::timestamp at time zone 'America/New_York'),
  '2026-12-02 08:00'::timestamp at time zone 'America/New_York', 'a non-IST clinic: 23:00 New York is deferred to 08:00 New York (its own zone)');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000b', 'c1610000-0000-4000-8000-000000002001', 'appointment_reminder', 'whatsapp',
                      '2026-12-01 23:00+05:30'),
  'allow:-', '23:00 IST is 12:30 in New York: not quiet for that clinic');

-- Quota (D-8): clinic A's quota is 2 this month. CLQ-16: only appointment reminders count; a booking confirmation does not.
insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, sent_at)
values ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'whatsapp', 'appointment_booked', 'appointment_booked', 'sent', now()),
       ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'sms', 'appointment_booked', 'appointment_booked_sms_fallback', 'delivered', now()),
       ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'whatsapp', 'appointment_reminder', 'appointment_reminder', 'sent', now());
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', 'whatsapp', now() + interval '1 second'),
  case when ((now() + interval '1 second') at time zone 'Asia/Kolkata')::time >= '21:00' or ((now() + interval '1 second') at time zone 'Asia/Kolkata')::time < '08:00'
       then 'defer:QUIET_HOURS' else 'allow:-' end,
  'quota - 1 reminders sent (two confirmations do not count, CLQ-16): the reminder is not stopped');
insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, sent_at)
values ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'whatsapp', 'appointment_reminder', 'appointment_reminder', 'delivered', now());
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder', 'whatsapp', now()),
  'block:QUOTA_EXCEEDED', 'at the quota, automated messages stop');
select is(pg_temp.gov('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'receipt_issued', 'whatsapp', now()),
  'allow:-', 'at the quota, a staff send still goes (D-8)');
select is(private.reminders_sent_this_month('c1610000-0000-4000-8000-00000000000a', now() + interval '40 days', 'Asia/Kolkata'), 0,
  'the quota counts the calendar month: next month starts at 0');

-- 2. At enqueue ---------------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001002', 'prescription_ready') - 'deduped',
  '{"id": null, "status": "blocked", "reason": "OPTED_OUT"}'::jsonb, 'enqueue x OPTED_OUT: no row, the reason returned');
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001005', 'prescription_ready') ->> 'reason',
  'CONSENT_WITHDRAWN', 'enqueue x CONSENT_WITHDRAWN');
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'appointment_reminder') ->> 'reason',
  'CONSENT_MISSING', 'enqueue x CONSENT_MISSING');
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001003', 'appointment_booked') ->> 'reason',
  'PATIENT_RESTRICTED', 'enqueue x PATIENT_RESTRICTED');
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000c', 'c1610000-0000-4000-8000-000000003001', 'appointment_booked') ->> 'reason',
  'CLINIC_LOCKED', 'enqueue x CLINIC_LOCKED');
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder') ->> 'reason',
  'QUOTA_EXCEEDED', 'enqueue x QUOTA_EXCEEDED (clinic A is at its quota)');
select is((select count(*)::int from public.communication_queue q
            where q.tenant_id in ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-00000000000c') and q.status = 'pending'),
  0, 'no blocked enqueue wrote a queue row');
-- V2-13b forward-fix (2026-12-04): the enqueue never defers to a time before now, so the fixed night of 2026-12-01 failed from
-- 2 Dec 2026; the night is now 30 days after the run (current_date is UTC; 23:00 New York of that date, due 08:00 the next day).
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000b', 'c1610000-0000-4000-8000-000000002001', 'appointment_reminder', 'whatsapp',
                      ((current_date + 30)::timestamp + time '23:00') at time zone 'America/New_York') ->> 'reason',
  'QUIET_HOURS', 'enqueue x QUIET_HOURS: queued and deferred');
select is((select q.next_retry_at from public.communication_queue q where q.tenant_id = 'c1610000-0000-4000-8000-00000000000b'
            and q.message_type = 'appointment_reminder'),
  ((current_date + 31)::timestamp + time '08:00') at time zone 'America/New_York', 'the deferred row is due at the end of the clinic''s quiet hours');
select is((select j.run_at from ops.jobs j where j.kind = 'message.send' and j.payload ->> 'queue_id' =
            (select q.id::text from public.communication_queue q where q.tenant_id = 'c1610000-0000-4000-8000-00000000000b' and q.message_type = 'appointment_reminder')),
  ((current_date + 31)::timestamp + time '08:00') at time zone 'America/New_York', 'its message.send job runs at that time too');
select is(pg_temp.enq('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'prescription_ready') ->> 'status',
  'pending', 'an allowed message is queued (pending)');

-- 3. At send (claim) ----------------------------------------------------------------------------------------------------------------------------
-- Rows queued while everything was fine; then the patient, the consent or the clinic changes.
select pg_temp.queued('c1610000-0000-4000-8000-00000000a001', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001007', 'prescription_ready');
update public.patients set whatsapp_opt_out = true where id = 'c1610000-0000-4000-8000-000000001007';
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a001'), 'none|cancelled:governance:OPTED_OUT',
  'send x OPTED_OUT: the row queued before the opt-out is cancelled at claim and not handed to the sender');
select is((select q.template_params ->> 'document_url' from public.communication_queue q where q.id = 'c1610000-0000-4000-8000-00000000a001'),
  '[redacted]', 'the cancelled row''s link is scrubbed (communication_queue_scrub_payload)');
update public.patients set whatsapp_opt_out = false where id = 'c1610000-0000-4000-8000-000000001007';

select pg_temp.queued('c1610000-0000-4000-8000-00000000a002', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001007', 'prescription_ready');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence)
values ('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001007', 'document_sharing_via_link', 'withdrawn', 'c1610000-0000-4000-8000-000000000102', 'staff_attestation');
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a002'), 'none|cancelled:governance:CONSENT_WITHDRAWN', 'send x CONSENT_WITHDRAWN');

select pg_temp.queued('c1610000-0000-4000-8000-00000000a003', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'appointment_reminder');
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a003'), 'none|cancelled:governance:CONSENT_MISSING', 'send x CONSENT_MISSING');

select pg_temp.queued('c1610000-0000-4000-8000-00000000a004', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001003', 'appointment_booked');
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a004'), 'none|cancelled:governance:PATIENT_RESTRICTED', 'send x PATIENT_RESTRICTED');

select pg_temp.queued('c1610000-0000-4000-8000-00000000a005', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001006', 'appointment_reminder');
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a005'), 'none|cancelled:governance:QUOTA_EXCEEDED', 'send x QUOTA_EXCEEDED');

select pg_temp.queued('c1610000-0000-4000-8000-00000000a006', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'marketing_blast');
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a006'), 'none|cancelled:governance:TYPE_UNKNOWN', 'send x TYPE_UNKNOWN');

select pg_temp.queued('c1610000-0000-4000-8000-00000000a007', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'appointment_booked');
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a007'), 'processing|processing:-', 'send x allow: the row is claimed');

-- Quiet hours at send: clinic N's quiet window is set around its current local time; its reminder row is deferred, not cancelled.
update public.tenant_messaging_config set quiet_hours_start = (now() at time zone 'America/New_York')::time - interval '1 hour',
       quiet_hours_end = (now() at time zone 'America/New_York')::time + interval '1 hour'
 where tenant_id = 'c1610000-0000-4000-8000-00000000000b';
insert into public.tenant_messaging_config (tenant_id, quiet_hours_start, quiet_hours_end)
select 'c1610000-0000-4000-8000-00000000000b', (now() at time zone 'America/New_York')::time - interval '1 hour',
       (now() at time zone 'America/New_York')::time + interval '1 hour'
 where not exists (select 1 from public.tenant_messaging_config where tenant_id = 'c1610000-0000-4000-8000-00000000000b');
select pg_temp.queued('c1610000-0000-4000-8000-00000000a008', 'c1610000-0000-4000-8000-00000000000b', 'c1610000-0000-4000-8000-000000002001', 'appointment_reminder');
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a008'), 'none|pending:-', 'send x QUIET_HOURS: not claimed, still pending');
select ok((select q.next_retry_at > now() + interval '50 minutes' and q.next_retry_at <= now() + interval '61 minutes'
             from public.communication_queue q where q.id = 'c1610000-0000-4000-8000-00000000a008'),
  '... and due at the end of the clinic''s quiet hours');

-- Locked at send: the clinic's access ends after the row was queued.
select pg_temp.queued('c1610000-0000-4000-8000-00000000a009', 'c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'receipt_issued');
update public.tenant_subscriptions set status = 'expired', access_ends_at = now() - interval '1 minute'
 where tenant_id = 'c1610000-0000-4000-8000-00000000000a';
select is(pg_temp.claim('c1610000-0000-4000-8000-00000000a009'), 'none|cancelled:governance:CLINIC_LOCKED', 'send x CLINIC_LOCKED');
update public.tenant_subscriptions set status = 'trialing', access_ends_at = now() + interval '15 days'
 where tenant_id = 'c1610000-0000-4000-8000-00000000000a';

-- 4. A blocked booking message does not undo the booking -------------------------------------------------------------------------------------
select set_config('request.jwt.claims', json_build_object('sub', 'c1610000-0000-4000-8000-000000000102', 'role', 'authenticated')::text, true);
select is(private.step_enqueue_booking_message('c1610000-0000-4000-8000-00000000000a', null, 'c1610000-0000-4000-8000-000000001002',
                                               'c1610000-0000-4000-8000-000000000101', now() + interval '1 day', 'Asia/Kolkata')
            - 'deduped',
  '{"id": null, "status": "blocked", "reason": "OPTED_OUT", "enqueued": false}'::jsonb,
  'the booking step reports enqueued false with the reason and raises nothing (the booking stands)');
select set_config('request.jwt.claims', '', true);

-- 5. Template parameter rules (04 L-B) ------------------------------------------------------------------------------------------------------------
select is(private.message_params_ok('{"patient_name": "Asha", "document_url": "https://app.example.test/r/abc"}',
                                    (select t.param_rules from ops.message_templates t where t.template_id = 'prescription_ready')),
  true, 'declared parameters of the right shape pass');
select is(private.message_params_ok('{"patient_name": "Asha", "note": "hello"}',
                                    (select t.param_rules from ops.message_templates t where t.template_id = 'prescription_ready')),
  false, 'an undeclared parameter is refused');
select is(private.message_params_ok('{"patient_name": "Visit https://evil.example.test now"}',
                                    (select t.param_rules from ops.message_templates t where t.template_id = 'prescription_ready')),
  false, 'a name parameter carrying a link (free text) is refused');
select is(private.message_params_ok(jsonb_build_object('patient_name', repeat('a', 201)),
                                    (select t.param_rules from ops.message_templates t where t.template_id = 'prescription_ready')),
  false, 'a value over its max length is refused');
select is(private.message_params_ok('{"amount": "500 rupees please call 9000000000"}',
                                    (select t.param_rules from ops.message_templates t where t.template_id = 'receipt_issued')),
  false, 'an amount parameter must be an amount');
select is(private.message_params_ok('{"document_url": "javascript:alert(1)"}',
                                    (select t.param_rules from ops.message_templates t where t.template_id = 'receipt_issued')),
  false, 'a link parameter must be one http(s) URL');
select throws_ok($$update ops.message_templates set param_rules = jsonb_set(param_rules, '{patient_name,source}', '"fixed_text"')
                    where template_id = 'receipt_issued'$$,
  '23514', null, 'a request-callable template cannot declare system copy (fixed_text)');
select throws_ok($$update ops.message_templates set params = params || '{note}'::text[] where template_id = 'receipt_issued'$$,
  '23514', null, 'every declared parameter needs a rule');
select throws_ok($$select pg_temp.enq('c1610000-0000-4000-8000-00000000000a', 'c1610000-0000-4000-8000-000000001001', 'prescription_ready',
                                     'whatsapp', now(), '{"patient_name": "Call me at https://evil.example.test"}')$$,
  'P0001', 'INPUT_INVALID', 'the internal writer enforces the rules (a link smuggled in a name is refused)');

select * from finish();
rollback;
