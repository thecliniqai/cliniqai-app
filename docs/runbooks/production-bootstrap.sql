-- docs/runbooks/production-bootstrap.sql: the one-time production bootstrap (V2-15 15-01 step 5, decision D-3).
-- Run by the PO, ONCE, after the production-migrate workflow has applied every migration
-- (docs/runbooks/production-setup.md §6). Agents never run it and never see the values.
--
-- It holds NO PO value: every value is a psql variable you pass on the command line, and the file refuses to run while any
-- variable is missing, still a placeholder, or malformed. Everything happens in one transaction: a refusal changes nothing.
--
--   psql "<production session-pooler URL, from your password manager>" \
--     -v admin_user_id='<uuid of the dedicated admin identity, Authentication > Users>' \
--     -v live_plan_id='<the LIVE Standard plan id, plan_..., Razorpay Dashboard in Live mode>' \
--     -v supplier_legal_name='<your legal name as on PAN/GST documents>' \
--     -v supplier_state_code='<two-digit GST state code, e.g. 27 for Maharashtra>' \
--     -v support_email='<support e-mail shown on /help>' \
--     -v uat_feedback_url='<UAT feedback link: https://... or mailto:...>' \
--     -v support_phone='<optional: support phone in E.164, e.g. +91..., or leave out>' \
--     -f docs/runbooks/production-bootstrap.sql
--
-- What it does (each step through a platform.* RPC, audited in platform_audit_log with channel `sql`):
--   0. refuses placeholders and bad shapes; refuses a database without migration 000205;
--   1. the first platform admin row: the ONE direct insert (no RPC can create the first admin, every platform.* RPC needs
--      an existing one); audited by the platform_admins_audit trigger (docs/runbooks/platform-admin-bootstrap.md §2);
--   2. supplier facts (legal name, GST state) and public_signup_open = false (13B D-10) via platform.update_settings;
--      GSTIN stays empty until G7;
--   2b. the /help support contact and UAT feedback link via platform.set_support_settings (000206, D-10);
--   3. marks the database production via platform.set_environment (one-way; from here the 000205 trigger refuses any
--      test-looking provider plan id);
--   4. the live Standard price via platform.create_plan_price: base 149900 paise + 18 % GST = plan amount 176882 paise
--      (Rs 1,499 + GST), linked to your live plan id; skipped if that id is already linked;
--   5. prints the verify block (ids and counts only).
-- Next: the `uat` campaign and its codes: docs/runbooks/uat-campaign.sql (lane C5; docs/runbooks/uat.md), then
-- `node scripts/prod/check-readiness.mjs --print` for the readiness verify.
-- Re-running after success is safe with the SAME admin_user_id (the admin insert, the settings, the environment mark and the
-- price are idempotent); with any other admin_user_id it is refused while an active admin exists (review R-6).

\set ON_ERROR_STOP on
\if :{?admin_user_id}
\else
  \set admin_user_id 'REPLACE-ME'
\endif
\if :{?live_plan_id}
\else
  \set live_plan_id 'REPLACE-ME'
\endif
\if :{?supplier_legal_name}
\else
  \set supplier_legal_name 'REPLACE-ME'
\endif
\if :{?supplier_state_code}
\else
  \set supplier_state_code 'REPLACE-ME'
\endif
\if :{?support_email}
\else
  \set support_email 'REPLACE-ME'
\endif
\if :{?uat_feedback_url}
\else
  \set uat_feedback_url 'REPLACE-ME'
\endif
\if :{?support_phone}
\else
  \set support_phone ''
\endif

begin;

-- The values travel as transaction-local settings (psql interpolates them here, quoted; the DO blocks read them back).
select set_config('bootstrap.admin_user_id', :'admin_user_id', true),
       set_config('bootstrap.live_plan_id', :'live_plan_id', true),
       set_config('bootstrap.supplier_legal_name', :'supplier_legal_name', true),
       set_config('bootstrap.supplier_state_code', :'supplier_state_code', true),
       set_config('bootstrap.support_email', :'support_email', true),
       set_config('bootstrap.uat_feedback_url', :'uat_feedback_url', true),
       set_config('bootstrap.support_phone', :'support_phone', true);

-- 0. Refuse placeholders, bad shapes and an unmigrated database -------------------------------------------------------------
do $$
declare
  v_admin text := current_setting('bootstrap.admin_user_id');
  v_plan text := current_setting('bootstrap.live_plan_id');
  v_name text := btrim(current_setting('bootstrap.supplier_legal_name'));
  v_state text := btrim(current_setting('bootstrap.supplier_state_code'));
  v_support_email text := btrim(current_setting('bootstrap.support_email'));
  v_feedback text := btrim(current_setting('bootstrap.uat_feedback_url'));
  v_phone text := btrim(current_setting('bootstrap.support_phone'));
begin
  if to_regprocedure('platform.set_environment(text, text, uuid)') is null then
    raise exception 'BOOTSTRAP_REFUSED: migration 000205 is not applied; run the production-migrate workflow first';
  end if;
  if to_regprocedure('platform.set_support_settings(jsonb, text, uuid)') is null then
    raise exception 'BOOTSTRAP_REFUSED: migration 000206 is not applied; run the production-migrate workflow first';
  end if;
  if v_support_email ~* 'replace-me|^<' or v_feedback ~* 'replace-me|^<' or v_phone ~* 'replace-me|^<' then
    raise exception 'BOOTSTRAP_REFUSED: a placeholder is unchanged (support_email, uat_feedback_url; support_phone is optional)';
  end if;
  if v_support_email = '' or v_feedback = '' then
    raise exception 'BOOTSTRAP_REFUSED: support_email and uat_feedback_url are required';
  end if;
  if v_admin ~* 'replace-me|^<' or v_plan ~* 'replace-me|^<' or v_name ~* 'replace-me|^<' or v_state ~* 'replace-me|^<' then
    raise exception 'BOOTSTRAP_REFUSED: a placeholder is unchanged (pass every -v variable listed at the top of this file)';
  end if;
  if v_admin !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'BOOTSTRAP_REFUSED: admin_user_id is not a lower-case uuid';
  end if;
  if not exists (select 1 from auth.users u where u.id = v_admin::uuid) then
    raise exception 'BOOTSTRAP_REFUSED: admin_user_id is not an Auth user of this project (create the identity first)';
  end if;
  -- Review R-6: a re-run with another admin_user_id must not add a second active admin through the direct insert below.
  -- Further admins are granted deliberately (platform-admin-bootstrap.md), never by re-running this file.
  if exists (select 1 from public.platform_admins a where a.revoked_at is null and a.user_id <> v_admin::uuid) then
    raise exception 'BOOTSTRAP_REFUSED: another active platform admin exists; re-run only with that admin''s admin_user_id';
  end if;
  if exists (select 1 from public.memberships m where m.user_id = v_admin::uuid) then
    raise exception 'BOOTSTRAP_REFUSED: the admin identity is a clinic member; use a dedicated identity (platform-admin-bootstrap.md)';
  end if;
  if private.provider_plan_id_looks_test(v_plan) then
    raise exception 'BOOTSTRAP_REFUSED: live_plan_id is not a live-shaped Razorpay plan id (plan_<letters/digits>, no test marker)';
  end if;
  if char_length(v_name) not between 2 and 200 then
    raise exception 'BOOTSTRAP_REFUSED: supplier_legal_name must be 2 to 200 characters';
  end if;
  if not coalesce(billing_internal.gst_state_code_valid(v_state), false) then
    raise exception 'BOOTSTRAP_REFUSED: supplier_state_code is not a GST state code (two digits)';
  end if;
end;
$$;

-- 1. The first platform admin (the one direct insert; audited by trigger) ----------------------------------------------------
insert into public.platform_admins (user_id, granted_by)
values (current_setting('bootstrap.admin_user_id')::uuid, null)
on conflict (user_id) do nothing;

-- 2. Supplier facts, signups closed ------------------------------------------------------------------------------------------
select platform.update_settings(
         jsonb_build_object('supplier_legal_name', current_setting('bootstrap.supplier_legal_name'),
                            'supplier_state', btrim(current_setting('bootstrap.supplier_state_code')),
                            'public_signup_open', false),
         'production bootstrap: supplier facts, signups closed (13B D-10)',
         current_setting('bootstrap.admin_user_id')::uuid) is not null as settings_updated;

-- 2b. The /help support contact and UAT feedback link (000206; shapes are checked by the table: INPUT_INVALID if bad) --------
select platform.set_support_settings(
         jsonb_build_object('support_email', current_setting('bootstrap.support_email'),
                            'support_phone', current_setting('bootstrap.support_phone'),
                            'uat_feedback_url', current_setting('bootstrap.uat_feedback_url')),
         'production bootstrap: support contact and UAT feedback link (D-10)',
         current_setting('bootstrap.admin_user_id')::uuid) is not null as support_settings_updated;

-- 3. Mark this database production (one-way) --------------------------------------------------------------------------------
select (platform.set_environment('production', 'production bootstrap',
                                 current_setting('bootstrap.admin_user_id')::uuid)).environment as environment;

-- 4. The live Standard price (Rs 1,499 + 18 % GST = 176882 paise), unless this plan id is already linked ----------------------
select case
         when exists (select 1 from public.plan_prices pp where pp.provider_plan_id = current_setting('bootstrap.live_plan_id'))
           then 'already linked'
         else (platform.create_plan_price('standard', 'flat_recurring', 149900, 1800, false,
                                          current_setting('bootstrap.live_plan_id'), now(),
                                          current_setting('bootstrap.admin_user_id')::uuid)).charge_amount_paise::text
       end as standard_live_price;

-- 5. Verify (paste back; ids and counts only) --------------------------------------------------------------------------------
select (select count(*) from public.platform_admins where revoked_at is null) as active_admins,
       (select environment from public.platform_settings where id) as environment,
       (select public_signup_open from public.platform_settings where id) as public_signup_open,
       (select supplier_state from public.platform_settings where id) as supplier_state,
       (select support_email is not null and uat_feedback_url is not null from public.platform_settings where id) as help_contact_set,
       (select count(*) from public.plan_prices pp join public.plans p on p.id = pp.plan_id
         where p.code = 'standard' and pp.provider_plan_id is not null and pp.charge_amount_paise = 176882
           and pp.active_from <= now() and (pp.active_until is null or pp.active_until > now())) as standard_live_prices,
       (select count(*) from public.plan_prices where private.provider_plan_id_looks_test(provider_plan_id)) as test_like_plan_ids,
       (select count(*) from public.platform_audit_log where channel = 'sql' and occurred_at > now() - interval '1 hour') as audit_rows_last_hour;
-- Expected: active_admins 1, environment production, public_signup_open f, supplier_state <your code>, help_contact_set t,
-- standard_live_prices 1, test_like_plan_ids 0, audit_rows_last_hour >= 4.

commit;
