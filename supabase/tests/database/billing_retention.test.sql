-- billing_retention.test.sql — V2-13b (migration 000186): the billing rules in the V2-13 retention registry.
--   1. six rules, seeded dry_run and unapproved, proposed by 000186; executors refuse live outside retention_execute;
--   2. dry run counts and a live run (approved inside a rolled-back subtransaction) of each delete/null rule: an incomplete clinic
--      8 days old is deleted (a 2-day-old one and a trialing one kept), an unconfirmed account 8 days old without a clinic is deleted
--      (a confirmed one and a fresh one kept), a 91-day-old webhook payload is cleared (the row stays), notices and findings purged;
--      saas_billing_8y only counts. A second live pass processes nothing.
-- Synthetic data only; the file rolls back.
begin;
select plan(14);

insert into auth.users (id, email, email_confirmed_at, created_at) values
  ('13b0e000-0000-4000-8000-000000000101', '13b0e-old-unconfirmed@example.test', null, now() - interval '8 days'),
  ('13b0e000-0000-4000-8000-000000000102', '13b0e-new-unconfirmed@example.test', null, now() - interval '1 day'),
  ('13b0e000-0000-4000-8000-000000000103', '13b0e-confirmed@example.test', now(), now() - interval '30 days'),
  ('13b0e000-0000-4000-8000-000000000104', '13b0e-approver@example.test', now(), now());
insert into public.tenants (id, name, created_at) values
  ('13b0e000-0000-4000-8000-00000000000a', 'Synthetic 13B retention old incomplete', now() - interval '8 days'),
  ('13b0e000-0000-4000-8000-00000000000b', 'Synthetic 13B retention new incomplete', now() - interval '2 days'),
  ('13b0e000-0000-4000-8000-00000000000c', 'Synthetic 13B retention trialing', now() - interval '30 days');
insert into public.memberships (user_id, tenant_id, role, status, full_name) values
  ('13b0e000-0000-4000-8000-000000000103', '13b0e000-0000-4000-8000-00000000000a', 'owner', 'active', 'Synthetic Owner');
update public.tenant_subscriptions set status = 'trialing', trial_start = now() - interval '1 day', trial_end = now() + interval '13 days',
       access_ends_at = now() + interval '14 days', trial_consumed = true where tenant_id = '13b0e000-0000-4000-8000-00000000000c';
insert into billing_internal.provider_webhook_events (event_id, event_type, received_at, signature_valid, payload) values
  ('evtT13bRetOld', 'subscription.charged', now() - interval '91 days', true, '{"subscription":"sub_x"}'),
  ('evtT13bRetNew', 'subscription.charged', now() - interval '10 days', true, '{"subscription":"sub_y"}');
insert into billing_internal.billing_notices (tenant_id, notice, due_on, claimed_at) values
  ('13b0e000-0000-4000-8000-00000000000c', 'debit_3d', current_date - 500, now() - interval '14 months');
insert into billing_internal.reconcile_findings (kind, tenant_id, found_at) values ('divergence', null, now() - interval '14 months');

create function pg_temp.live_total(p_rule text) returns text language plpgsql as $f$
declare
  v_total bigint := 0;
  v_rows bigint;
  v_second bigint;
  v_guard int := 0;
  v_after text;
begin
  begin
    insert into ops.retention_runs (id, rule_key, mode, source, run_day, as_of, status, finished_at)
    values ('13b0e000-0000-4000-8000-0000000009ff', p_rule, 'dry_run', 'manual', current_date, now(), 'done', now());
    update private.retention_rules set mode = 'live', approved_run_id = '13b0e000-0000-4000-8000-0000000009ff',
           approved_by = '13b0e000-0000-4000-8000-000000000104', approved_at = now() where key = p_rule;
    loop
      v_rows := (private.retention_execute(p_rule, 'live', now(), 2) ->> 'rows')::bigint;
      v_total := v_total + v_rows;
      v_guard := v_guard + 1;
      exit when v_rows < 2 or v_guard > 100;
    end loop;
    v_second := (private.retention_execute(p_rule, 'live', now(), 2) ->> 'rows')::bigint;
    v_after := concat_ws('|',
      (select count(*) from public.tenants where id::text like '13b0e000-%'),
      (select count(*) from auth.users where id::text like '13b0e000-%'),
      (select count(*) from billing_internal.provider_webhook_events where event_id like 'evtT13bRet%' and payload = '{}'::jsonb));
    raise exception 'rollback' using errcode = 'P0099';
  exception when sqlstate 'P0099' then
    null;
  end;
  return v_total || '/' || v_second || '|' || v_after;
end;
$f$;
create function pg_temp.dry(p_rule text) returns bigint language sql as $f$
  select (private.retention_execute(p_rule, 'dry_run', now(), 1) ->> 'rows')::bigint
$f$;

select is((select count(*)::int from private.retention_rules where proposed_by = 'migration:000186_billing_retention'
            and mode = 'dry_run' and approved_run_id is null), 6, 'six billing rules, dry_run and unapproved');
select throws_ok($$select private.ret_incomplete_clinics_7d('live', now(), 10)$$, '42501', null,
  'an executor refuses live outside retention_execute');

select is(pg_temp.dry('incomplete_clinics_7d'), 1::bigint, 'dry run: one incomplete clinic older than 7 days');
select is(split_part(pg_temp.live_total('incomplete_clinics_7d'), '|', 1), '1/0', 'live: it is deleted, a second pass deletes nothing');
select is(split_part(pg_temp.live_total('incomplete_clinics_7d'), '|', 2), '2', 'the 2-day-old incomplete clinic and the trialing clinic stay');

select is(pg_temp.dry('unconfirmed_users_7d'), 1::bigint, 'dry run: one unconfirmed account older than 7 days without a clinic');
select is(split_part(pg_temp.live_total('unconfirmed_users_7d'), '|', 1), '1/0', 'live: it is deleted once');
select is(split_part(pg_temp.live_total('unconfirmed_users_7d'), '|', 3), '3', 'the fresh unconfirmed, the confirmed and the approver accounts stay');

select is(pg_temp.dry('webhook_payloads_90d'), 1::bigint, 'dry run: one webhook payload older than 90 days');
select is(split_part(pg_temp.live_total('webhook_payloads_90d'), '|', 1), '1/0', 'live: its payload is cleared once');
select is(split_part(pg_temp.live_total('webhook_payloads_90d'), '|', 4), '1', 'only the old payload is cleared (the row stays for dedupe)');

select is(split_part(pg_temp.live_total('billing_notices_13m'), '|', 1), '1/0', 'live: the 14-month-old notice row is deleted');
select is(split_part(pg_temp.live_total('billing_findings_13m'), '|', 1), '1/0', 'live: the 14-month-old finding is deleted');
select is(pg_temp.dry('saas_billing_8y'), 0::bigint, 'saas_billing_8y only counts (nothing older than 8 years here)');

select * from finish();
rollback;
