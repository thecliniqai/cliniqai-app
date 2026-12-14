-- Migration: 000202_contract_cleanup.sql
-- V2-14 close, lane B3 (14-PLAN "Inherited items": 04-07d/e). Contract step.
--
-- ops.jobs carries two indexes that lead with tenant_id: jobs_tenant_id (tenant_id), from 000031, and
-- jobs_tenant_last_claimed_at (tenant_id, last_claimed_at), from 04-07d (the fair claim). Every lookup by tenant_id (the claim's
-- per-tenant scan, the tenants FK's ON DELETE check, the tenant purge) is served by the composite, so the single-column index only
-- costs writes on the hottest queue table. Proof: supabase/tests/database/security_fixes_14.test.sql (section 7).
DROP INDEX IF EXISTS ops.jobs_tenant_id;
