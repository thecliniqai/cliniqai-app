-- Production bootstrap SQL (environments plan C8; V2-15 15-02; runbooks platform-admin-bootstrap.md, razorpay-live.md).
--
-- Run by the PO in the PRODUCTION project's SQL editor (Dashboard > SQL editor, as postgres), one block at a time, after
-- the first `production.yml` migrate run (docs/runbooks/production-migrate.md) and after the admin identity exists
-- (docs/runbooks/platform-admin-bootstrap.md §1). Never run it on staging or demo; never from an agent.
--
-- PLACEHOLDERS ONLY. Replace each <...> in the SQL editor, never in this file: scripts/prod/check-readiness.mjs fails if
-- a UUID or a Razorpay plan id is committed here. Paste back counts and ids only (the verify blocks), never an e-mail.

-- 0. Which project is this? Must print the PRODUCTION ref (Dashboard > Project Settings > General), and the migration
--    count must equal the number of files in supabase/migrations at the release that was migrated.
select current_database() as database,
       (select count(*) from supabase_migrations.schema_migrations) as applied_migrations,
       (select max(version) from supabase_migrations.schema_migrations) as newest_migration;

-- 1. The platform admin (platform-admin-bootstrap.md §2). The only direct insert into platform_admins; everything
--    afterwards goes through platform.* RPCs. <admin-user-uuid> = Authentication > Users > the dedicated admin identity.
begin;
insert into public.platform_admins (user_id, granted_by)
values ('<admin-user-uuid>', null);
select count(*) as active_admins from public.platform_admins where revoked_at is null;   -- expected: 1
commit;

-- 2. The live Standard price (razorpay-live.md §2), ONLY after Razorpay KYC and the live plan exist. Until then
--    production runs without Razorpay keys (UAT comp fallback, docs/runbooks/uat.md §4); skip this block.
--    Base 149900 paise + 18 % GST (1800 bp), GST-exclusive: the generated charge is 176882 paise = the Razorpay live
--    plan amount (SUBSCRIPTIONS_AND_PLANS.md §1, PO-20). <live plan id> = Razorpay Dashboard > Subscriptions > Plans.
--    <effective-from> = when the price starts, e.g. '2027-01-15 00:00+05:30'.
select platform.create_plan_price('standard', 'flat_recurring', 149900, 1800, false,
                                  '<live plan id>', '<effective-from>', p_actor => '<admin-user-uuid>');

-- 3. Verify (paste back the numbers).
select count(*) filter (where provider_plan_id like 'plan\_%') as live_ids,
       count(*) filter (where provider_plan_id ilike '%test%')  as test_like_ids,
       count(*) filter (where charge_amount_paise = 176882)      as standard_at_176882
from public.plan_prices;
-- expected after block 2: live_ids >= 1, test_like_ids = 0, standard_at_176882 >= 1

-- 4. Read-only role for the plan job and the fresh-backup gate of production.yml (same as docs/runbooks/staging.md §3,
--    then 04-P16), run once after the first migrate run. If the role already exists (created before C9), run only the
--    two C9 grants and the verify query below. Set the password yourself afterwards (`alter role clinicos_drift_ro with password ...`)
--    from the password manager; build PRODUCTION_DB_URL_RO from it (Session pooler, user clinicos_drift_ro.<ref>).
create role clinicos_drift_ro with login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls
  connection limit 2;
grant connect on database postgres to clinicos_drift_ro;
grant usage on schema public to clinicos_drift_ro;
alter role clinicos_drift_ro set default_transaction_read_only = on;
alter role clinicos_drift_ro set statement_timeout = '60s';
grant usage on schema supabase_migrations to clinicos_drift_ro;
grant select on supabase_migrations.schema_migrations to clinicos_drift_ro;
-- C9 fresh-backup gate (production.yml migrate, scripts/prod/backup-gate.mjs): the newest backup's status and age only,
-- through the definer function of migration 000214 (ops.backup_runs itself stays unreadable: RLS on, no policy).
grant usage on schema ops to clinicos_drift_ro;
grant execute on function ops.backup_freshness(text) to clinicos_drift_ro;
-- Verify (expected: t, f): the role may call the function but not read the table.
select has_function_privilege('clinicos_drift_ro', 'ops.backup_freshness(text)', 'execute') as freshness_ok,
       has_table_privilege('clinicos_drift_ro', 'ops.backup_runs', 'select') as table_readable;
