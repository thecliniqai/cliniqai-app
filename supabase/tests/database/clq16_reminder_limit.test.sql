-- clq16_reminder_limit.test.sql — Jira CLQ-16 (migration 000198; PO decisions 2026-12-11).
--   1. Default limit 300: the column default and the no-row fallback of the sending rule.
--   2. Reminders-only count: confirmations, receipts and Rx/lab links (sent), and pending or failed reminders, do not count; reminders
--      the provider accepted this month in the clinic zone do, and so do reminders claimed and in flight (processing; a failed one
--      does not).
--   3. At the limit: the reminder producer leaves the reminder skipped with QUOTA_EXCEEDED and queues nothing; staff-initiated messages
--      (booking confirmation, receipt, prescription link) are still allowed and queued.
--   4. Platform-admin control: credits this month and the monthly limit move the rule; credits of another month do not count; both
--      writes are platform-admin only (non-admin, aal1 admin, clinic owner refused; members cannot write the columns), need a reason and
--      leave one audit row with before/after; the warning entry is service-role only.
--   5. Warnings: list at 80 % (below the limit) and at 100 % with the active owner's address; the claim is atomic and once per month and
--      threshold (a second claim is refused; a sent warning is not listed again; a released one is claimable again; a stale unsent
--      claim is claimable again); another clinic's figures never mix in (cross-tenant).
-- Synthetic data only; the file rolls back.
begin;
select plan(48);

-- Fixtures -------------------------------------------------------------------------------------------------------------------------------
insert into auth.users (id, email) values
  ('c1600000-0000-4000-8000-000000000001', 'clq16-admin@example.test'),
  ('c1600000-0000-4000-8000-000000000101', 'clq16-owner-a@example.test'),
  ('c1600000-0000-4000-8000-000000000102', 'clq16-receptionist-a@example.test'),
  ('c1600000-0000-4000-8000-000000000201', 'clq16-owner-b@example.test');
insert into public.platform_admins (user_id) values ('c1600000-0000-4000-8000-000000000001');
insert into public.tenants (id, name, timezone) values
  ('c1600000-0000-4000-8000-00000000000a', 'Synthetic CLQ16 Clinic A', 'Asia/Kolkata'),
  ('c1600000-0000-4000-8000-00000000000b', 'Synthetic CLQ16 Clinic B', 'Asia/Kolkata'),
  ('c1600000-0000-4000-8000-00000000000c', 'Synthetic CLQ16 Clinic C', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id in ('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-00000000000b', 'c1600000-0000-4000-8000-00000000000c');
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('c1600000-0000-4000-8000-000000000101', 'c1600000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('c1600000-0000-4000-8000-000000000102', 'c1600000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A'),
  ('c1600000-0000-4000-8000-000000000201', 'c1600000-0000-4000-8000-00000000000b', 'owner', 'Synthetic Owner B');
-- Clinic A: limit 5, quiet hours off (the producer's due time does not move). Clinic B: limit 10. Clinic C: no config row.
insert into public.tenant_messaging_config (tenant_id, monthly_quota, quiet_hours_enabled) values
  ('c1600000-0000-4000-8000-00000000000a', 5, false),
  ('c1600000-0000-4000-8000-00000000000b', 10, false);
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('c1600000-0000-4000-8000-000000001001', 'c1600000-0000-4000-8000-00000000000a', 'Synthetic Reminder Patient', '+919000016601', 'c1600000-0000-4000-8000-000000000101'),
  ('c1600000-0000-4000-8000-000000002001', 'c1600000-0000-4000-8000-00000000000b', 'Synthetic Other Clinic Patient', '+919000016602', 'c1600000-0000-4000-8000-000000000201');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, evidence, recorded_at) values
  ('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_communications', 'granted', 'c1600000-0000-4000-8000-000000000102', 'staff_attestation', now()),
  ('c1600000-0000-4000-8000-00000000000b', 'c1600000-0000-4000-8000-000000002001', 'appointment_communications', 'granted', 'c1600000-0000-4000-8000-000000000201', 'staff_attestation', now());

-- n queue rows of a type and status for a clinic, sent (or not) now.
create function pg_temp.msgs(p_tenant text, p_patient text, p_type text, p_status text, p_n integer, p_sent_at timestamptz default now())
returns void language sql as $f$
  insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, sent_at)
  select p_tenant::uuid, p_patient::uuid, 'whatsapp', p_type, p_type, p_status,
         case when p_status in ('sent', 'delivered', 'read') then p_sent_at end
    from generate_series(1, p_n)
$f$;
create function pg_temp.gov(p_tenant text, p_patient text, p_type text) returns text language sql as $f$
  select g.decision || ':' || coalesce(g.reason, '-')
    from private.message_governance(p_tenant::uuid, p_patient::uuid, null, p_type, 'whatsapp', now()) g
$f$;
create function pg_temp.cnt(p_tenant text) returns integer language sql as $f$
  select private.reminders_sent_this_month(p_tenant::uuid, now(), 'Asia/Kolkata')
$f$;
create function pg_temp.lim(p_tenant text) returns integer language sql as $f$
  select private.reminder_month_limit(p_tenant::uuid, now(), 'Asia/Kolkata')
$f$;
-- p_sql as (role, user, aal); 'ok' / the single value, or 'error:<sqlstate>:<message>'. Effects are kept on success.
create function pg_temp.as_role(p_role text, p_user uuid, p_aal text, p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims',
      case when p_user is null then '' else json_build_object('sub', p_user, 'role', p_role, 'aal', p_aal)::text end, true);
    perform set_config('request.headers', '', true);
    execute format('set local role %I', p_role);
    execute p_sql into v_out;
    reset role;
    perform set_config('request.jwt.claims', '', true);
    v_out := coalesce(v_out, 'ok');
  exception when others then
    reset role;
    perform set_config('request.jwt.claims', '', true);
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;
create function pg_temp.adm(p_sql text) returns text language sql as $f$
  select pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000001', 'aal2', p_sql)
$f$;
create function pg_temp.svc(p_sql text) returns text language sql as $f$
  select pg_temp.as_role('service_role', null, null, p_sql)
$f$;
create temp table c16_month on commit drop as select date_trunc('month', now() at time zone 'Asia/Kolkata')::date as m;

-- 1. Default 300 -------------------------------------------------------------------------------------------------------------------------
select is((select column_default from information_schema.columns
            where table_schema = 'public' and table_name = 'tenant_messaging_config' and column_name = 'monthly_quota'),
  '300', 'the clinic''s monthly limit defaults to 300 (PO 2026-12-11)');
select is(pg_temp.lim('c1600000-0000-4000-8000-00000000000c'), 300, 'a clinic with no config row is limited at 300');
select is((select count(*)::int from public.tenant_messaging_config where monthly_quota = 200), 0,
  'no clinic is left on the old 200 default');

-- 2. What counts -------------------------------------------------------------------------------------------------------------------------
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_booked', 'sent', 3);
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'receipt_issued', 'delivered', 2);
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'prescription_ready', 'read', 2);
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'lab_report_uploaded', 'sent', 2);
select is(pg_temp.cnt('c1600000-0000-4000-8000-00000000000a'), 0, 'confirmations, receipts, Rx and lab links do not count');
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'pending', 2);
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'dead_letter', 1);
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'cancelled', 1);
select is(pg_temp.cnt('c1600000-0000-4000-8000-00000000000a'), 0, 'queued, failed and cancelled reminders do not count');
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'sent', 2);
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'delivered', 1);
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'read', 1);
-- Last month (clinic zone) does not count.
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'sent', 3,
                    ((select m from c16_month)::timestamp - interval '1 hour') at time zone 'Asia/Kolkata');
select is(pg_temp.cnt('c1600000-0000-4000-8000-00000000000a'), 4, 'the reminders accepted this calendar month count (sent, delivered, read)');
-- Another clinic's reminders never mix in.
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000b', 'c1600000-0000-4000-8000-000000002001', 'appointment_reminder', 'sent', 9);
select is(pg_temp.cnt('c1600000-0000-4000-8000-00000000000a') || '/' || pg_temp.cnt('c1600000-0000-4000-8000-00000000000b'), '4/9',
  'each clinic counts only its own reminders');
-- Review fix: a reminder claimed and in flight (processing) counts, so concurrent sends cannot pass the limit; a failed one does not.
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000b', 'c1600000-0000-4000-8000-000000002001', 'appointment_reminder', 'processing', 1);
select is(pg_temp.cnt('c1600000-0000-4000-8000-00000000000b') || ':'
          || pg_temp.gov('c1600000-0000-4000-8000-00000000000b', 'c1600000-0000-4000-8000-000000002001', 'appointment_reminder'),
  '10:block:QUOTA_EXCEEDED', '9 accepted + 1 processing of 10: the in-flight reminder counts and the next one is blocked');
update public.communication_queue set status = 'failed', updated_at = now()
 where tenant_id = 'c1600000-0000-4000-8000-00000000000b' and status = 'processing';
select is(pg_temp.cnt('c1600000-0000-4000-8000-00000000000b') || ':'
          || pg_temp.gov('c1600000-0000-4000-8000-00000000000b', 'c1600000-0000-4000-8000-000000002001', 'appointment_reminder'),
  '9:allow:-', 'the same reminder failed: it no longer counts and a reminder goes again');
select is(pg_temp.gov('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder'), 'allow:-',
  '4 of 5: a reminder still goes');

-- 3. At the limit ------------------------------------------------------------------------------------------------------------------------
select pg_temp.msgs('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder', 'sent', 1);
select is(pg_temp.gov('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder'),
  'block:QUOTA_EXCEEDED', '5 of 5: the reminder is blocked QUOTA_EXCEEDED');
-- The producer: a booked visit 24 h from now (window due now) gets a skipped reminder with the reason and no queue row.
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, estimated_duration_minutes, created_by)
values ('c1600000-0000-4000-8000-000000003001', 'c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001',
        'c1600000-0000-4000-8000-000000000101', 'scheduled', 'booked', now() + interval '24 hours', true, 15, 'c1600000-0000-4000-8000-000000000101');
select is(private.produce_appointment_reminders(now(), 50) ->> 'skipped', '1', 'the producer skips the due reminder');
select is((select status || ':' || reason || ':' || (queue_id is null)::text from public.appointment_reminders
            where visit_id = 'c1600000-0000-4000-8000-000000003001'),
  'skipped:QUOTA_EXCEEDED:true', 'the reminder is recorded skipped with QUOTA_EXCEEDED and nothing is queued (never sent later)');
-- Other messages keep going.
select is(pg_temp.gov('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_booked'), 'allow:-',
  'at the limit a booking confirmation still goes');
select is(pg_temp.gov('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'receipt_issued'), 'allow:-',
  'at the limit a receipt still goes');
select is(private.enqueue_message_internal('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', null, 'whatsapp',
            'prescription_ready', 'prescription_ready', '{"patient_name": "Synthetic", "document_url": "https://app.example.test/r/synthetic-token"}',
            null, null, '{}'::jsonb, now(), null, null) ->> 'status',
  'pending', 'at the limit a prescription link is still queued');
select is(pg_temp.cnt('c1600000-0000-4000-8000-00000000000a'), 5, 'and none of them moved the reminder count');

-- 4. Platform-admin control --------------------------------------------------------------------------------------------------------------
create temp table c16_audit_before on commit drop as select count(*)::int as n from public.platform_audit_log;
select is(pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000101', 'aal2',
            $$select public.platform_add_reminder_credits('c1600000-0000-4000-8000-00000000000a', 100, 'more please')::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'the clinic owner cannot add credits to their own clinic');
select is(pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000201', 'aal2',
            $$select public.platform_set_reminder_limit('c1600000-0000-4000-8000-00000000000a', 5000, 'synthetic')::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'another clinic''s owner cannot raise this clinic''s limit (cross-tenant)');
select is(pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000001', 'aal1',
            $$select public.platform_add_reminder_credits('c1600000-0000-4000-8000-00000000000a', 100, 'synthetic')::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a platform admin without MFA (aal1) is refused');
select is(pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000001', 'aal2',
            $$select public.platform_reminder_usage('c1600000-0000-4000-8000-00000000000a')::text$$) <> 'error',
  true, 'control: the admin reads the usage');
select is(pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000101', 'aal2',
            $$select public.platform_reminder_usage('c1600000-0000-4000-8000-00000000000a')::text$$),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'the clinic owner cannot call the platform usage read');
select is(pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000101', 'aal2',
            $$update public.tenant_messaging_config set reminder_credits = 1000, reminder_credits_month = date_trunc('month', now())::date
               where tenant_id = 'c1600000-0000-4000-8000-00000000000a' returning 'updated'$$) like 'error:42501:%',
  true, 'the owner cannot write the credit columns directly');
select is(pg_temp.adm($$select public.platform_add_reminder_credits('c1600000-0000-4000-8000-00000000000a', 3, '   ')::text$$),
  'error:P0001:INPUT_INVALID', 'a blank reason is refused');
select is(pg_temp.adm($$select public.platform_add_reminder_credits('c1600000-0000-4000-8000-00000000000a', 0, 'synthetic')::text$$),
  'error:P0001:INPUT_INVALID', 'zero credits are refused');
select is((select count(*)::int from public.platform_audit_log) - (select n from c16_audit_before), 0, 'no refused call left an audit row');

select is(pg_temp.adm($$select (public.platform_add_reminder_credits('c1600000-0000-4000-8000-00000000000a', 3, 'busy week, PO ok') ->> 'credits')$$),
  '3', 'the admin adds 3 reminders for this month');
select is(pg_temp.lim('c1600000-0000-4000-8000-00000000000a') || ':' ||
          pg_temp.gov('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder'),
  '8:allow:-', 'the sending rule reads the credits: limit 8, reminders go again');
select is((select actor_id::text || ':' || channel || ':' || (payload ->> 'reason') || ':' || (payload #>> '{before,credits}') || '>' ||
                  (payload #>> '{after,credits}')
             from public.platform_audit_log where action = 'messaging.add_reminder_credits' and target_tenant_id = 'c1600000-0000-4000-8000-00000000000a'),
  'c1600000-0000-4000-8000-000000000001:ui:busy week, PO ok:0>3', 'audited: the admin, channel ui, the reason, before and after');
select is(pg_temp.adm($$select (public.platform_add_reminder_credits('c1600000-0000-4000-8000-00000000000a', 2, 'synthetic') ->> 'credits')$$),
  '5', 'a second grant in the same month adds up (3 + 2)');
-- Credits of an earlier month do not count.
update public.tenant_messaging_config set reminder_credits_month = ((select m from c16_month) - interval '1 month')::date
 where tenant_id = 'c1600000-0000-4000-8000-00000000000a';
select is(pg_temp.lim('c1600000-0000-4000-8000-00000000000a') || ':' ||
          pg_temp.gov('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder'),
  '5:block:QUOTA_EXCEEDED', 'last month''s credits count as 0 this month');
select is(pg_temp.adm($$select (public.platform_add_reminder_credits('c1600000-0000-4000-8000-00000000000a', 1, 'synthetic') ->> 'credits')$$),
  '1', 'a grant this month replaces an earlier month''s credits');
update public.tenant_messaging_config set reminder_credits = 0 where tenant_id = 'c1600000-0000-4000-8000-00000000000a';

select is(pg_temp.adm($$select public.platform_set_reminder_limit('c1600000-0000-4000-8000-00000000000a', 0, 'synthetic')::text$$),
  'error:P0001:INPUT_INVALID', 'a limit below 1 is refused');
select is(pg_temp.adm($$select (public.platform_set_reminder_limit('c1600000-0000-4000-8000-00000000000a', 6, 'raise for pilot') ->> 'monthly_limit')$$),
  '6', 'the admin raises the monthly limit to 6');
select is((select (payload #>> '{before,monthly_limit}') || '>' || (payload #>> '{after,monthly_limit}') || ':' || (payload ->> 'reason')
             from public.platform_audit_log where action = 'messaging.set_reminder_limit' and target_tenant_id = 'c1600000-0000-4000-8000-00000000000a'),
  '5>6:raise for pilot', 'audited with before/after and the reason');
select is(pg_temp.gov('c1600000-0000-4000-8000-00000000000a', 'c1600000-0000-4000-8000-000000001001', 'appointment_reminder'), 'allow:-',
  'the sending rule reads the new limit (5 of 6)');
select is(pg_temp.adm($$select (public.platform_set_reminder_limit('c1600000-0000-4000-8000-00000000000c', 400, 'synthetic') ->> 'monthly_limit')$$),
  '400', 'the admin sets a limit for a clinic with no config row');
select is(pg_temp.lim('c1600000-0000-4000-8000-00000000000c'), 400, 'the clinic gets a config row with the new limit');
select is(pg_temp.adm($$select public.platform_reminder_usage('c1600000-0000-4000-8000-00000000000a')::text$$)::jsonb - 'month',
  '{"sent": 5, "limit": 6, "credits": 0, "monthly_limit": 6}'::jsonb, 'the usage read: sent, monthly limit, credits, limit');

-- 5. Warnings ----------------------------------------------------------------------------------------------------------------------------
select is(pg_temp.as_role('authenticated', 'c1600000-0000-4000-8000-000000000101', 'aal2',
            $$select public.reminder_limit_warnings_system('list', null, null, null, now())::text$$) like 'error:42501:%',
  true, 'a signed-in member cannot call the warning entry');
-- A at 5/6 (83 %): the 80 % warning. B at 9/10 → raise B to 9: 100 %.
update public.tenant_messaging_config set monthly_quota = 9 where tenant_id = 'c1600000-0000-4000-8000-00000000000b';
create temp table c16_list on commit drop as
  select x from jsonb_array_elements(pg_temp.svc($$select public.reminder_limit_warnings_system('list', null, null, null, now())::text$$)::jsonb) x
   where x ->> 'tenant_id' like 'c1600000-%';
select is((select string_agg((x ->> 'clinic_name') || ':' || (x ->> 'threshold') || ':' || (x ->> 'sent') || '/' || (x ->> 'limit') || ':' ||
                             coalesce(x ->> 'owner_email', '-'), ' | ' order by x ->> 'clinic_name') from c16_list),
  'Synthetic CLQ16 Clinic A:80:5/6:clq16-owner-a@example.test | Synthetic CLQ16 Clinic B:100:9/9:clq16-owner-b@example.test',
  'list: A at 80 %, B at 100 % (only 100: it is past both), each with its own owner''s address and count');
select is(pg_temp.svc(format($$select public.reminder_limit_warnings_system('claim', 'c1600000-0000-4000-8000-00000000000b', %L, 100, now())::text$$,
                             (select m from c16_month))),
  'true', 'the first claim of (B, month, 100) wins');
select is(pg_temp.svc(format($$select public.reminder_limit_warnings_system('claim', 'c1600000-0000-4000-8000-00000000000b', %L, 100, now())::text$$,
                             (select m from c16_month))),
  'false', 'a second claim of the same warning is refused (once per month per threshold)');
select is(pg_temp.svc(format($$select public.reminder_limit_warnings_system('release', 'c1600000-0000-4000-8000-00000000000b', %L, 100, now())::text$$,
                             (select m from c16_month)))
          || ':' ||
          pg_temp.svc(format($$select public.reminder_limit_warnings_system('claim', 'c1600000-0000-4000-8000-00000000000b', %L, 100, now())::text$$,
                             (select m from c16_month))),
  'true:true', 'a failed send releases the claim; the next scan claims it again');
select is(pg_temp.svc(format($$select public.reminder_limit_warnings_system('sent', 'c1600000-0000-4000-8000-00000000000b', %L, 100, now())::text$$,
                             (select m from c16_month)))
          || ':' ||
          pg_temp.svc(format($$select public.reminder_limit_warnings_system('claim', 'c1600000-0000-4000-8000-00000000000b', %L, 100, now() + interval '2 hours')::text$$,
                             (select m from c16_month))),
  'true:false', 'a sent warning is never claimed again that month');
select is((select count(*)::int from jsonb_array_elements(
            pg_temp.svc($$select public.reminder_limit_warnings_system('list', null, null, null, now() + interval '1 hour')::text$$)::jsonb) x
           where x ->> 'tenant_id' like 'c1600000-%'),
  1, 'the sent warning is no longer listed (only A''s 80 % remains)');
-- A stale unsent claim (a worker that died) is claimable again after 30 minutes.
select is(pg_temp.svc(format($$select public.reminder_limit_warnings_system('claim', 'c1600000-0000-4000-8000-00000000000a', %L, 80, now())::text$$,
                             (select m from c16_month)))
          || ':' ||
          pg_temp.svc(format($$select public.reminder_limit_warnings_system('claim', 'c1600000-0000-4000-8000-00000000000a', %L, 80, now() + interval '31 minutes')::text$$,
                             (select m from c16_month))),
  'true:true', 'an unsent claim older than 30 minutes is claimable again');
select is(pg_temp.svc($$select public.reminder_limit_warnings_system('claim', 'c1600000-0000-4000-8000-00000000000a', '2026-12-15', 80, now())::text$$),
  'error:P0001:INPUT_INVALID', 'a month that is not a first day is refused');

select * from finish();
rollback;
