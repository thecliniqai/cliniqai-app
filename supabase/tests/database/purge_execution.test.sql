-- purge_execution.test.sql — V2-13 13-03 (migration 000179; P1-17, D-2, D-3, D-8).
--   1. approval: platform admin only; the run must be a finished dry run of the same rule, < 7 days old; the approver is never the
--      proposer; the rule goes live and the approval is in platform_audit_log; suspend puts it back at once.
--   2. tracer: an approved communications_12m deletes the old queue rows; a second run deletes nothing.
--   3. fails-without (High: irreversible without approval): with the mode check removed (private.retention_rule_live answering true,
--      inside a rolled-back subtransaction), retention_execute deletes for a dry_run rule; restored, it refuses.
--   4. erasure execution: not before the cool-off (not_due); then the patient's messages, reminders, share tokens, command results
--      naming the patient and AI links go; consent becomes the tombstone; clinical rows, files and invoices stay; the patient is erased
--      and restricted; a second run and a run after a withdrawal change nothing; a restrict decision deletes nothing.
--   5. storage queue: claim takes pending rows once (a second claim gets none), finish marks done, a failed row returns to pending.
-- The file rolls back. Synthetic data only.
begin;
select plan(35);
-- V2-14 000201 (D-9, SEC-14-019): the sensitive commands refuse a JWT whose session is not live. Every user this file creates gets a
-- live auth.sessions row with id = user id, and the claims below carry it as session_id (rolled back with the file).
create function pg_temp.b3_live_session() returns trigger language plpgsql as $b3$
begin
  insert into auth.sessions (id, user_id, created_at, updated_at) values (new.id, new.id, now(), now()) on conflict do nothing;
  return new;
end
$b3$;
create trigger b3_live_session after insert on auth.users for each row execute function pg_temp.b3_live_session();

insert into auth.users (id, email) values
  ('f7f00000-0000-4000-8000-000000000101', 'f7f-owner-a@example.test'),
  ('f7f00000-0000-4000-8000-000000000104', 'f7f-receptionist-a@example.test'),
  ('f7f00000-0000-4000-8000-000000000901', 'f7f-platform-admin@example.test');
insert into public.platform_admins (user_id) values ('f7f00000-0000-4000-8000-000000000901');
insert into public.tenants (id, name, timezone) values ('f7f00000-0000-4000-8000-00000000000a', 'Synthetic 000179 Purge A', 'Asia/Kolkata');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now(), trial_end = now() + interval '14 days',
       access_ends_at = now() + interval '15 days', trial_consumed = true,
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1)
 where s.tenant_id = 'f7f00000-0000-4000-8000-00000000000a' and s.status = 'incomplete';
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('f7f00000-0000-4000-8000-000000000101', 'f7f00000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner A'),
  ('f7f00000-0000-4000-8000-000000000104', 'f7f00000-0000-4000-8000-00000000000a', 'receptionist', 'Synthetic Receptionist A');
insert into public.patients (id, tenant_id, full_name, phone, created_by) values
  ('f7f00000-0000-4000-8000-000000001001', 'f7f00000-0000-4000-8000-00000000000a', 'Synthetic Erase One', '+919000017401', 'f7f00000-0000-4000-8000-000000000101'),
  ('f7f00000-0000-4000-8000-000000001002', 'f7f00000-0000-4000-8000-00000000000a', 'Synthetic Restrict Two', '+919000017402', 'f7f00000-0000-4000-8000-000000000101');
insert into public.visits (id, tenant_id, patient_id, doctor_id, origin_type, created_by, status, scheduled_at) values
  ('f7f00000-0000-4000-8000-000000003001', 'f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001001', 'f7f00000-0000-4000-8000-000000000101', 'scheduled', 'f7f00000-0000-4000-8000-000000000101', 'booked', now() + interval '1 day'),
  ('f7f00000-0000-4000-8000-000000003002', 'f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001002', 'f7f00000-0000-4000-8000-000000000101', 'scheduled', 'f7f00000-0000-4000-8000-000000000101', 'booked', now() + interval '2 days');
insert into public.invoices (tenant_id, visit_id, patient_id, invoice_number) values
  ('f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000003001', 'f7f00000-0000-4000-8000-000000001001', 'F7F-0001');
insert into public.patient_documents (id, tenant_id, patient_id, title, original_filename, storage_path, file_size_bytes, mime_type, uploaded_by) values
  ('f7f00000-0000-4000-8000-000000005001', 'f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001001', 'Synthetic report', 'r.pdf',
   'tenants/f7f00000-0000-4000-8000-00000000000a/patients/f7f00000-0000-4000-8000-000000001001/labs/r.pdf', 10, 'application/pdf', 'f7f00000-0000-4000-8000-000000000101');
insert into public.communication_queue (tenant_id, patient_id, appointment_id, channel, message_type, template_id, status, created_at) values
  ('f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001001', 'f7f00000-0000-4000-8000-000000003001', 'in_app', 'synthetic', 'synthetic', 'cancelled', now()),
  ('f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001002', null, 'in_app', 'synthetic', 'synthetic', 'cancelled', now()),
  ('f7f00000-0000-4000-8000-00000000000a', null, null, 'in_app', 'synthetic', 'synthetic', 'cancelled', now() - interval '13 months'),
  ('f7f00000-0000-4000-8000-00000000000a', null, null, 'in_app', 'synthetic', 'synthetic', 'cancelled', now() - interval '14 months');
insert into public.document_share_tokens (tenant_id, document_id, resource_type, resource_id, token_hash, expires_at, created_by) values
  ('f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000005001', 'patient_document', 'f7f00000-0000-4000-8000-000000005001', repeat('d', 64), now() + interval '1 day', 'f7f00000-0000-4000-8000-000000000101');
insert into private.command_results (tenant_id, client_request_id, command, actor_id, request_hash, result) values
  ('f7f00000-0000-4000-8000-00000000000a', gen_random_uuid(), 'public.synthetic', 'f7f00000-0000-4000-8000-000000000101', 'h', '{"patient_id": "f7f00000-0000-4000-8000-000000001001"}'),
  ('f7f00000-0000-4000-8000-00000000000a', gen_random_uuid(), 'public.synthetic', 'f7f00000-0000-4000-8000-000000000101', 'h', '{"patient_id": "f7f00000-0000-4000-8000-000000001002"}');
insert into public.consent_records (tenant_id, patient_id, consent_type, status, recorded_by, guardian_name, guardian_relation) values
  ('f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001001', 'treatment', 'granted', 'f7f00000-0000-4000-8000-000000000101', 'Synthetic Guardian', 'father');

create function pg_temp.as_user(p_user text, p_sql text) returns text language plpgsql as $f$
declare
  v_out text;
begin
  begin
    perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'session_id', p_user, 'role', 'authenticated')::text, true);
    perform set_config('request.headers', json_build_object('x-clinicos-tenant', 'f7f00000-0000-4000-8000-00000000000a')::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  perform set_config('request.jwt.claims', '', true);
  perform set_config('request.headers', '', true);
  return v_out;
end;
$f$;
create function pg_temp.try(p_sql text) returns text language plpgsql as $f$
declare v text;
begin
  execute p_sql into v;
  return coalesce(v, 'ok');
exception when others then
  return 'error:' || sqlerrm;
end;
$f$;

-- Dry runs to approve from (the platform admin's dry run of every rule, and a stale one).
select set_config('f7f.runs', platform.retention_dry_run_all('f7f00000-0000-4000-8000-000000000901')::text, true);
create function pg_temp.run_of(p_rule text) returns text language sql as $f$
  select e ->> 'run_id' from jsonb_array_elements(current_setting('f7f.runs')::jsonb) e where e ->> 'rule' = p_rule
$f$;
insert into ops.retention_runs (id, rule_key, mode, source, run_day, as_of, status, started_at, finished_at) values
  ('f7f00000-0000-4000-8000-0000000009a1', 'communications_12m', 'dry_run', 'manual', current_date - 8, now() - interval '8 days', 'done', now() - interval '8 days', now() - interval '8 days'),
  ('f7f00000-0000-4000-8000-0000000009a2', 'communications_12m', 'dry_run', 'manual', current_date, now(), 'running', now(), null);

-- 1. Approval ------------------------------------------------------------------------------------------------------------------------------------
select is(jsonb_array_length(current_setting('f7f.runs')::jsonb), 30, 'retention_dry_run_all: one dry run per rule (30 with the V2-13b billing, V2-13c lifecycle, 000209 WhatsApp guard and 000212 signature capture rules)');
select is((select row_count from ops.retention_runs where id = pg_temp.run_of('communications_12m')::uuid), 2::bigint,
  'the dry run counts the two queue rows older than 12 months');
select is(pg_temp.as_user('f7f00000-0000-4000-8000-000000000101',
  format($q$select platform.approve_retention_rule('communications_12m', %L, 'Synthetic approval')::text$q$, pg_temp.run_of('communications_12m'))),
  'error:42501:PLATFORM_ADMIN_REQUIRED', 'a clinic owner cannot approve');
select is(pg_temp.try($$select platform.approve_retention_rule('communications_12m', 'f7f00000-0000-4000-8000-0000000009a1', 'Synthetic approval', 'f7f00000-0000-4000-8000-000000000901')::text$$),
  'error:RETENTION_RUN_STALE', 'a dry run older than 7 days is refused');
select is(pg_temp.try($$select platform.approve_retention_rule('communications_12m', 'f7f00000-0000-4000-8000-0000000009a2', 'Synthetic approval', 'f7f00000-0000-4000-8000-000000000901')::text$$),
  'error:RETENTION_RUN_INVALID', 'an unfinished run is refused');
select is(pg_temp.try(format($q$select platform.approve_retention_rule('communications_12m', %L, 'Synthetic approval', 'f7f00000-0000-4000-8000-000000000901')::text$q$,
                             pg_temp.run_of('command_results_30d'))),
  'error:RETENTION_RUN_INVALID', 'another rule''s run is refused');
select is(pg_temp.try(format($q$select platform.approve_retention_rule('communications_12m', %L, 'x', 'f7f00000-0000-4000-8000-000000000901')::text$q$,
                             pg_temp.run_of('communications_12m'))),
  'error:INPUT_INVALID', 'a note is required');
update private.retention_rules set proposed_by = 'f7f00000-0000-4000-8000-000000000901' where key = 'notifications_12m';
select is(pg_temp.try(format($q$select platform.approve_retention_rule('notifications_12m', %L, 'Synthetic approval', 'f7f00000-0000-4000-8000-000000000901')::text$q$,
                             pg_temp.run_of('notifications_12m'))),
  'error:RETENTION_APPROVER_IS_PROPOSER', 'the proposer cannot approve their own rule (two people)');
select is(pg_temp.try(format($q$select platform.approve_retention_rule('communications_12m', %L, 'Synthetic approval', 'f7f00000-0000-4000-8000-000000000901') ->> 'mode'$q$,
                             pg_temp.run_of('communications_12m'))),
  'live', 'a platform admin approves the rule from its fresh dry run');
select is((select approved_run_id::text from private.retention_rules where key = 'communications_12m'), pg_temp.run_of('communications_12m'),
  'the approval names the run');
select is((select count(*)::int from public.platform_audit_log where action = 'retention.rule_approved' and payload ->> 'rule' = 'communications_12m'), 1,
  'the approval is in the platform audit log');

-- 2. Tracer ---------------------------------------------------------------------------------------------------------------------------------------
select is((private.retention_execute('communications_12m', 'live', now(), 100) ->> 'rows')::int, 2, 'the approved rule deletes the two old queue rows');
select is((select count(*)::int from public.communication_queue where tenant_id = 'f7f00000-0000-4000-8000-00000000000a'), 2, 'the current rows stay');
select is((private.retention_execute('communications_12m', 'live', now(), 100) ->> 'rows')::int, 0, 'a second run deletes nothing');
select is(pg_temp.try($$select platform.suspend_retention_rule('communications_12m', 'Synthetic pause', 'f7f00000-0000-4000-8000-000000000901') ->> 'mode'$$),
  'dry_run', 'suspend puts the rule back in dry run');
select throws_ok($$select private.retention_execute('communications_12m', 'live', now(), 100)$$, '42501', 'RETENTION_NOT_APPROVED',
  'a suspended rule no longer runs live');

-- 3. Fails-without (High: irreversible without approval) -----------------------------------------------------------------------------------
create function pg_temp.without_mode_check() returns text language plpgsql as $f$
declare v text;
begin
  begin
    create or replace function private.retention_rule_live(p_rule private.retention_rules) returns boolean language sql immutable as 'select true';
    v := private.retention_execute('command_results_30d', 'live', now() + interval '31 days', 100) ->> 'rows';
    raise exception 'rollback' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;
  return v;
end;
$f$;
select ok(pg_temp.without_mode_check()::int >= 2, 'fails-without: with the mode check removed, a dry_run rule deletes live');
select throws_ok($$select private.retention_execute('command_results_30d', 'live', now() + interval '31 days', 100)$$, '42501', 'RETENTION_NOT_APPROVED',
  '... restored by the rollback: refused');

-- 4. Erasure execution ---------------------------------------------------------------------------------------------------------------------------
select set_config('f7f.erase', pg_temp.as_user('f7f00000-0000-4000-8000-000000000101',
  $$select public.privacy_request_create('f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001001', 'erasure', null, gen_random_uuid()) ->> 'request_id'$$), true);
select set_config('f7f.restrict', pg_temp.as_user('f7f00000-0000-4000-8000-000000000104',
  $$select public.privacy_request_create('f7f00000-0000-4000-8000-00000000000a', 'f7f00000-0000-4000-8000-000000001002', 'erasure', null, gen_random_uuid()) ->> 'request_id'$$), true);
select is(pg_temp.as_user('f7f00000-0000-4000-8000-000000000101', format(
  $q$select public.privacy_request_decide('f7f00000-0000-4000-8000-00000000000a', %L, 'erase', 'Synthetic reason', gen_random_uuid()) ->> 'status'$q$, current_setting('f7f.erase'))),
  'scheduled', 'the owner erases the owner''s own request: 24-hour cool-off');
select is(pg_temp.as_user('f7f00000-0000-4000-8000-000000000101', format(
  $q$select public.privacy_request_decide('f7f00000-0000-4000-8000-00000000000a', %L, 'restrict', 'Synthetic reason', gen_random_uuid()) ->> 'status'$q$, current_setting('f7f.restrict'))),
  'executed', 'the owner restricts the other patient');
select is(private.execute_privacy_request(current_setting('f7f.erase')::uuid, now()) ->> 'status', 'not_due', 'not before the cool-off ends');
select is((select count(*)::int from public.communication_queue where patient_id = 'f7f00000-0000-4000-8000-000000001001'), 1, '... nothing was deleted');
select is(private.execute_privacy_request(current_setting('f7f.erase')::uuid, now() + interval '25 hours') ->> 'status', 'executed', 'after it, the erasure runs');
select is((select count(*)::int from public.communication_queue where patient_id = 'f7f00000-0000-4000-8000-000000001001'
             or appointment_id = 'f7f00000-0000-4000-8000-000000003001'), 0, 'the patient''s messages are deleted');
select is((select count(*)::int from public.document_share_tokens where tenant_id = 'f7f00000-0000-4000-8000-00000000000a'), 0, 'the share link is deleted');
select is((select count(*)::text || '/' || count(*) filter (where result ->> 'patient_id' = 'f7f00000-0000-4000-8000-000000001002')
             from private.command_results where command = 'public.synthetic'), '1/1', 'command results naming the patient are deleted (the other patient''s stays)');
select is((select coalesce(guardian_name, '-') || '/' || status from public.consent_records where patient_id = 'f7f00000-0000-4000-8000-000000001001'),
  '-/granted', 'consent becomes the tombstone (purpose and status kept, guardian cleared)');
select is((select count(*)::text from public.visits where patient_id = 'f7f00000-0000-4000-8000-000000001001') || '/' ||
          (select count(*)::text from public.invoices where patient_id = 'f7f00000-0000-4000-8000-000000001001') || '/' ||
          (select count(*)::text from public.patient_documents where patient_id = 'f7f00000-0000-4000-8000-000000001001'),
  '1/1/1', 'the clinical record, the invoice and the file stay under the legal hold (C-1)');
select is((select status || ':' || (erased_at is not null)::text from public.patients where id = 'f7f00000-0000-4000-8000-000000001001'), 'erased:true',
  'the patient is erased');
select is(private.execute_privacy_request(current_setting('f7f.erase')::uuid, now() + interval '25 hours') ->> 'status', 'executed',
  'a second run is a no-op (the request is already executed)');
select is((select count(*)::int from public.communication_queue where patient_id = 'f7f00000-0000-4000-8000-000000001002'), 1,
  'a restrict decision deleted nothing');

-- 5. Storage queue -------------------------------------------------------------------------------------------------------------------------------
insert into ops.storage_deletions (id, bucket, path, tenant_id, reason) values
  ('f7f00000-0000-4000-8000-000000006001', 'clinic-records', 'f7f/a.pdf', 'f7f00000-0000-4000-8000-00000000000a', 'retention:test'),
  ('f7f00000-0000-4000-8000-000000006002', 'clinic-records', 'f7f/b.pdf', 'f7f00000-0000-4000-8000-00000000000a', 'retention:test');
select set_config('role', 'service_role', true);
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
select is((select count(*)::int from public.storage_deletion_claim_system(100) c where c.path like 'f7f/%'), 2, 'the job claims the pending objects');
select is((select count(*)::int from public.storage_deletion_claim_system(100) c where c.path like 'f7f/%'), 0, 'a second claim gets none of them');
select is(public.storage_deletion_finish_system(array['f7f00000-0000-4000-8000-000000006001'::uuid], array['f7f00000-0000-4000-8000-000000006002'::uuid])::text,
  '{"done": 1, "failed": 1}', 'finish marks one done and returns one to the queue');
reset role;
select is((select string_agg(status, ',' order by path) from ops.storage_deletions where path like 'f7f/%'), 'done,pending', 'states after finish');

select * from finish();
rollback;
