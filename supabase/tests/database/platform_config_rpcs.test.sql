-- platform_config_rpcs.test.sql — V2-13c plan 13C-02 (SUB-09 tenant detail and actions, Plans & prices, ops panels; SUB §8.1,
-- §9.3; PO-21; D-2, D-13, D-14; T-13C-01, T-13C-02, T-13C-06). The actor rule of every new RPC is in platform_rpcs.test.sql.
--   1. tenant_detail: closed keys at every level (no clinical key), counts, owner contact, no provider ids or webhook payload;
--      one tenant.detail audit row;
--   2. revoke_override: deletes the row, event + audit with before; unknown override refused;
--   3. update_settings: closed key list, types, GSTIN format + checksum, purge >= lock window, before/after audit;
--   4. set_plan_terms / set_plan_entitlement: values, refusals (PO-21 ai.* on the base plan, core.* off), audit; a new grace
--      applies to the next past_due transition (time-travel through billing_internal.lifecycle_tick);
--   5. request_reconcile: one tenant-less billing.sync_subscription job for the stored subscription; refused without one;
--   6. ops wrappers: dead letters, replay (audited), RUM, alerts;
--   7. reset_member_mfa_record: answers the member's factor ids with an audit row; refused for a platform admin and a
--      non-member;
--   8. every portal entry is SECURITY INVOKER and EXECUTE for authenticated only.
-- Synthetic data only; the file rolls back.
begin;
select plan(41);

insert into auth.users (id, email) values
  ('13c02000-0000-4000-8000-000000000001', 'c13c02-admin@example.test'),
  ('13c02000-0000-4000-8000-000000000002', 'c13c02-owner@example.test'),
  ('13c02000-0000-4000-8000-000000000003', 'c13c02-doctor@example.test'),
  ('13c02000-0000-4000-8000-000000000004', 'c13c02-loner@example.test');
insert into public.platform_admins (user_id) values ('13c02000-0000-4000-8000-000000000001');
insert into public.tenants (id, name) values ('13c02000-0000-4000-8000-00000000000a', 'Synthetic 13C-02 Clinic');
insert into public.memberships (user_id, tenant_id, role, full_name) values
  ('13c02000-0000-4000-8000-000000000002', '13c02000-0000-4000-8000-00000000000a', 'owner', 'Synthetic Owner 13C02'),
  ('13c02000-0000-4000-8000-000000000003', '13c02000-0000-4000-8000-00000000000a', 'doctor', 'Synthetic Doctor 13C02');
update public.tenant_subscriptions s
   set status = 'active',
       plan_price_id = (select pp.id from public.plan_prices pp join public.plans p on p.id = pp.plan_id
                         where p.code = 'standard' order by pp.active_from limit 1),
       current_period_start = now() - interval '5 days', current_period_end = now() + interval '25 days',
       access_ends_at = now() + interval '26 days', provider_subscription_id = 'sub_Synth13C02',
       mandate_method = 'upi', mandate_display = 'syn***@upi'
 where tenant_id = '13c02000-0000-4000-8000-00000000000a';
insert into billing_internal.provider_webhook_events (event_id, event_type, provider_subscription_id, payload, received_at)
values ('evt_Synth13C02a', 'subscription.charged', 'sub_Synth13C02', '{"contact": "+919999900001"}', now() - interval '1 day');
insert into public.tenant_entitlement_overrides (tenant_id, key, enabled, limit_value, reason, granted_by)
values ('13c02000-0000-4000-8000-00000000000a', 'ai.scribe', true, null, 'pilot', '13c02000-0000-4000-8000-000000000001');
insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret) values
  ('13c02000-0000-4000-8000-0000000000f1', '13c02000-0000-4000-8000-000000000003', 'Authenticator app', 'totp', 'verified', now(), now(), 'SYNTHETICSECRETD'),
  ('13c02000-0000-4000-8000-0000000000f2', '13c02000-0000-4000-8000-000000000001', 'Phone', 'totp', 'verified', now(), now(), 'SYNTHETICSECRETE');

create function pg_temp.adm(p_sql text) returns text language plpgsql as $f$
declare v_out text;
begin
  begin
    perform set_config('request.jwt.claims',
      json_build_object('sub', '13c02000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aal', 'aal2')::text, true);
    set local role authenticated;
    execute p_sql into v_out;
    reset role;
    v_out := coalesce(v_out, 'ok');
  exception when others then
    reset role;
    v_out := 'error:' || sqlstate || ':' || sqlerrm;
  end;
  return v_out;
end;
$f$;
-- All keys of a jsonb value, recursively (object keys only).
create function pg_temp.all_keys(j jsonb) returns setof text language sql as $f$
  select distinct k from jsonb_path_query(j, 'lax $.**') v,
         jsonb_object_keys(case when jsonb_typeof(v) = 'object' then v else '{}'::jsonb end) k
$f$;

-- 1. tenant_detail -----------------------------------------------------------------------------------------------------
create temp table c02_detail on commit drop as
  select pg_temp.adm($$select public.platform_tenant_detail('13c02000-0000-4000-8000-00000000000a')::text$$)::jsonb as d;
select is((select d #>> '{subscription,status}' || ':' || (d #>> '{subscription,plan_code}') || ':' || (d #>> '{owner,email}') || ':' ||
                  (d #>> '{counts,members}') || ':' || (d #>> '{subscription,mandate_display}') from c02_detail),
  'active:standard:c13c02-owner@example.test:2:syn***@upi', 'tenant_detail: status, plan, owner email, counts, masked mandate');
select is((select jsonb_array_length(d -> 'webhook_events') || ':' || (d #>> '{webhook_events,0,event_type}') from c02_detail),
  '1:subscription.charged', 'webhook events by type and time');
select is_empty(
  $$ select k from c02_detail, pg_temp.all_keys(d) k
      where k not in ('tenant','subscription','owner','members','counts','events','payments','invoices','overrides','webhook_events',
        'id','name','created_at','status','version','plan_code','charge_amount_paise','trial_start','trial_end','current_period_start',
        'current_period_end','access_ends_at','cancel_at_period_end','canceled_at','cancel_source','past_due_since','grace_until',
        'halted_at','expired_at','archive_at','archived_at','purge_at','purged_at','comp_until','provider','provider_status',
        'provider_synced_at','has_provider_subscription','mandate_method','mandate_display','mandate_authenticated_at',
        'mandate_revoked_at','access_level','email','user_id','role','patients','visits','storage_objects','storage_bytes',
        'type','from_status','to_status','actor_type','reason','occurred_at','amount_paise','method','captured_at','refunded_paise',
        'number','doc_type','issued_at','total_paise','key','enabled','limit_value','expires_at','event_type','received_at',
        'processed_at','last_error') $$,
  'tenant_detail returns only allow-listed keys (no clinical key, no provider ids, no payload)');
select ok((select d::text not like '%sub_Synth13C02%' and d::text not like '%+919999900001%' from c02_detail),
  'neither the provider subscription id nor a webhook payload value is returned');
select is((select count(*)::int from public.platform_audit_log where action = 'tenant.detail'
            and target_tenant_id = '13c02000-0000-4000-8000-00000000000a'), 1, 'one tenant.detail audit row');
select is(pg_temp.adm($$select public.platform_tenant_detail('13c02000-0000-4000-8000-0000000000ff')::text$$),
  'error:P0002:TENANT_NOT_FOUND', 'an unknown clinic is not found');

-- 2. revoke_override ---------------------------------------------------------------------------------------------------
select is(pg_temp.adm($$select public.platform_revoke_override('13c02000-0000-4000-8000-00000000000a', 'ai.scribe', 'pilot over')::text$$),
  'ok', 'revoke_override succeeds');
select is((select count(*)::int from public.tenant_entitlement_overrides where tenant_id = '13c02000-0000-4000-8000-00000000000a'), 0,
  'the override row is gone');
select is((select (payload -> 'before' ->> 'enabled') || ':' || channel from public.platform_audit_log
            where action = 'entitlement.revoke_override'), 'true:ui', 'audit row with before, channel ui');
select is((select count(*)::int from public.subscription_events where type = 'entitlement.override_revoked'
            and tenant_id = '13c02000-0000-4000-8000-00000000000a'), 1, 'one subscription event');
select is(pg_temp.adm($$select public.platform_revoke_override('13c02000-0000-4000-8000-00000000000a', 'ai.scribe', 'again')::text$$),
  'error:P0002:OVERRIDE_NOT_FOUND', 'revoking a missing override is not found');

-- 3. update_settings ---------------------------------------------------------------------------------------------------
select is(pg_temp.adm($$select (public.platform_update_settings('{"pending_charge_buffer_hours": 12, "public_signup_open": true}', 'tune') ->> 'pending_charge_buffer_hours')$$),
  '12', 'update_settings changes a closed key');
select is((select (payload -> 'before' ->> 'public_signup_open') is not null and (payload -> 'after' ->> 'pending_charge_buffer_hours') = '12'
             from public.platform_audit_log where action = 'settings.update'), true, 'audit row with before and after of the changed keys');
select is_empty(
  $$ select p from (values
      ('{"api_v1_enabled": true}', 'error:P0001:SETTING_UNKNOWN'),
      ('{"ai_features": {}}', 'error:P0001:SETTING_UNKNOWN'),
      ('{}', 'error:P0001:INPUT_INVALID'),
      ('{"lock_window_days": "30"}', 'error:P0001:INPUT_INVALID'),
      ('{"lock_window_days": -1}', 'error:P0001:INPUT_INVALID'),
      ('{"lock_window_days": 400}', 'error:P0001:INPUT_INVALID'),
      ('{"public_signup_open": "yes"}', 'error:P0001:INPUT_INVALID'),
      ('{"supplier_gstin": "27AAPFU0939F1ZX"}', 'error:P0001:GSTIN_INVALID'),
      ('{"supplier_gstin": "not-a-gstin"}', 'error:P0001:GSTIN_INVALID'),
      ('{"supplier_state": "99"}', 'error:P0001:INPUT_INVALID'),
      ('{"sac": "99831"}', 'error:P0001:INPUT_INVALID')) v(p, want)
     where pg_temp.adm(format('select public.platform_update_settings(%L::jsonb, %L)::text', p, 'x')) <> want $$,
  'update_settings refuses unknown keys, wrong types, out-of-range values, an invalid GSTIN (checksum) and state, a bad SAC');
select is(pg_temp.adm($$select (public.platform_update_settings('{"supplier_gstin": "27aapfu0939f1zv", "supplier_state": "27"}', 'gst') ->> 'supplier_gstin')$$),
  '27AAPFU0939F1ZV', 'a valid GSTIN (checksum) is stored upper-cased');
select is(pg_temp.adm($$select public.platform_update_settings('{"purge_after_days": 10}', 'x')::text$$),
  'error:P0001:INPUT_INVALID', 'the purge horizon cannot be shorter than the lock window');

-- 4. plan terms and entitlements ---------------------------------------------------------------------------------------
select is(pg_temp.adm($$select (public.platform_set_plan_terms('standard', null, null, 2, 'shorter grace') ->> 'renewal_grace_days')$$),
  '2', 'set_plan_terms changes the renewal grace');
select is((select (payload -> 'before' ->> 'renewal_grace_days') || '>' || (payload -> 'after' ->> 'renewal_grace_days')
             from public.platform_audit_log where action = 'catalogue.set_plan_terms'), '7>2', 'audit before/after');
select is_empty(
  $$ select t from unnest(array[
       $q$select public.platform_set_plan_terms('standard', null, null, null, 'x')::text$q$,
       $q$select public.platform_set_plan_terms('standard', 91, null, null, 'x')::text$q$,
       $q$select public.platform_set_plan_terms('standard', null, -1, null, 'x')::text$q$]) t
      where pg_temp.adm(t) <> 'error:P0001:INPUT_INVALID' $$, 'set_plan_terms refuses nothing-to-change and out-of-range values');
select is(pg_temp.adm($$select public.platform_set_plan_terms('nope', 1, null, null, 'x')::text$$), 'error:P0002:PLAN_NOT_FOUND', 'unknown plan');
select is(pg_temp.adm($$select (public.platform_set_plan_entitlement('standard', 'messaging.monthly_quota', true, 900, 'quota') ->> 'limit_value')$$),
  '900', 'set_plan_entitlement sets a quota limit');
select is(pg_temp.adm($$select public.platform_set_plan_entitlement('standard', 'ai.scribe', true, null, 'x')::text$$),
  'error:P0001:ENTITLEMENT_CHANGE_REFUSED', 'PO-21: an ai.* key cannot be switched on for the base plan');
select is(pg_temp.adm($$select public.platform_set_plan_entitlement('standard', 'core.*', false, null, 'x')::text$$),
  'error:P0001:ENTITLEMENT_CHANGE_REFUSED', 'core.* is never switched off from the portal');
select is(pg_temp.adm($$select (public.platform_set_plan_entitlement('standard_trial', 'ai.scribe.monthly_drafts', true, 1000, 'trial quota') ->> 'limit_value')$$),
  '1000', 'the trial plan''s AI draft quota can be edited');
select is(pg_temp.adm($$select public.platform_set_plan_entitlement('standard', 'messaging.monthly_quota', true, null, 'x')::text$$),
  'error:P0001:INPUT_INVALID', 'a limit key needs a limit');
-- The new grace applies without a deploy: a renewal debit failing now locks at +2 days, not +7.
update public.tenant_subscriptions set current_period_end = now() - interval '1 hour', access_ends_at = now() + interval '23 hours',
       status = 'active' where tenant_id = '13c02000-0000-4000-8000-00000000000a';
select lives_ok($$select billing_internal.lifecycle_tick(now() + interval '1 day')$$, 'lifecycle tick at +1 day');
select is((select status || ':' || (extract(epoch from (grace_until - past_due_since)) / 86400)::int::text
             from public.tenant_subscriptions where tenant_id = '13c02000-0000-4000-8000-00000000000a'),
  'past_due:2', 'the past-due clinic gets the new 2-day renewal grace (no deploy)');

-- 5. request_reconcile -------------------------------------------------------------------------------------------------
select ok(pg_temp.adm($$select public.platform_request_reconcile('13c02000-0000-4000-8000-00000000000a', 'check provider')::text$$) ~ '^[0-9a-f-]{36}$',
  'request_reconcile answers a job id');
select is((select count(*)::int || ':' || min(kind) || ':' || coalesce(min(tenant_id::text), 'none') || ':' || min(payload ->> 'subscription_id')
             from ops.jobs where dedupe_key like 'billing.sync:sub_Synth13C02:admin_%'),
  '1:billing.sync_subscription:none:sub_Synth13C02', 'one tenant-less sync job for the stored subscription');
update public.tenant_subscriptions set provider_subscription_id = null where tenant_id = '13c02000-0000-4000-8000-00000000000a';
select is(pg_temp.adm($$select public.platform_request_reconcile('13c02000-0000-4000-8000-00000000000a', 'x')::text$$),
  'error:P0001:SUBSCRIPTION_STATE_INVALID', 'no provider subscription: refused');

-- 6. ops wrappers ------------------------------------------------------------------------------------------------------
insert into ops.jobs (id, kind, payload, status, attempts, max_attempts, last_error, finished_at, dedupe_key)
values ('13c02000-0000-4000-8000-0000000000d1', 'email.invite', '{}', 'dead', 5, 5, 'provider_down: synthetic', now(), 'c13c02-dead-1');
select ok(pg_temp.adm($$select count(*)::text from public.platform_dead_letters() d where d ->> 'job_id' = '13c02000-0000-4000-8000-0000000000d1' and d ->> 'last_error_code' = 'provider_down'$$) = '1',
  'dead letters list the job with its error code only');
select is(pg_temp.adm($$select public.platform_replay_dead_letter('13c02000-0000-4000-8000-0000000000d1', 'provider back')::text$$), 'ok',
  'replay succeeds');
select is((select status from ops.jobs where id = '13c02000-0000-4000-8000-0000000000d1') || ':' ||
          (select count(*)::text from public.platform_audit_log where action = 'ops.replay_dead_letter'), 'pending:1',
  'the job is pending again and the replay is audited');
select is(pg_temp.adm($$select public.platform_replay_dead_letter('13c02000-0000-4000-8000-0000000000d1', 'again')::text$$),
  'error:P0001:JOB_NOT_REPLAYABLE', 'a job that is not dead is not replayable');
select is(pg_temp.adm($$select count(*)::text from public.platform_rum_report(7)$$) ~ '^[0-9]+$', true, 'the RUM report runs');
select is(pg_temp.adm($$select count(*)::text from public.platform_rum_report(0)$$), 'error:P0001:INPUT_INVALID', 'RUM days are bounded');

-- 7. reset_member_mfa_record (D-14) ------------------------------------------------------------------------------------
select is(pg_temp.adm($$select public.platform_reset_member_mfa_record('13c02000-0000-4000-8000-000000000003', 'phone lost, identity checked')::text$$),
  '{13c02000-0000-4000-8000-0000000000f1}', 'the member''s factor ids are answered');
select is((select target_tenant_id::text || ':' || (payload ->> 'factors') from public.platform_audit_log where action = 'member.reset_mfa'),
  '13c02000-0000-4000-8000-00000000000a:1', 'audited against the member''s clinic, before the Auth call');
select is(pg_temp.adm($$select public.platform_reset_member_mfa_record('13c02000-0000-4000-8000-000000000001', 'x')::text$$),
  'error:P0001:MFA_RESET_REFUSED', 'a platform admin''s factors are never reset from the portal');
select is(pg_temp.adm($$select public.platform_reset_member_mfa_record('13c02000-0000-4000-8000-000000000004', 'x')::text$$),
  'error:P0002:MEMBER_NOT_FOUND', 'a user with no clinic is refused');

-- 8. entries -----------------------------------------------------------------------------------------------------------
select is_empty(
  $$ select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'platform\_%'
        and (p.prosecdef or has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('service_role', p.oid, 'EXECUTE')
             or not has_function_privilege('authenticated', p.oid, 'EXECUTE')) $$,
  'every public.platform_* entry is SECURITY INVOKER and EXECUTE for authenticated only');

select * from finish();
rollback;
