/**
 * V2-13c 13C-01 step 5 (AUTH §4.6; T-13C-07): the platform admin break-glass drill on the LOCAL stack only
 * (docs/runbooks/platform-admin-break-glass.md). Synthetic data; every statement runs as `postgres` inside the local DB container
 * named after supabase/config.toml's project_id (never a URL, never the hosted project).
 *
 *   npx tsx scripts/platform/break-glass-drill.ts --local
 *
 * Steps: a synthetic admin with two verified TOTP factors → delete the factors as postgres → the hand-written audit row →
 * `platform.whoami()` as that user (aal1) reports 0 factors (the portal shows the MFA page) → cleanup. Exit 0 = drill passed.
 */
import { randomUUID } from "node:crypto";
import { psql } from "../../tests/helpers/sql";

if (!process.argv.includes("--local")) {
  console.error("usage: break-glass-drill.ts --local (the drill runs against the local stack only)");
  process.exit(2);
}

const uid = randomUUID();
const email = `break-glass-drill-${uid.slice(0, 8)}@example.test`;
const one = (sql: string) => psql(sql)[0] ?? "";
const step = (label: string, ok: boolean) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
  if (!ok) process.exitCode = 1;
};

try {
  psql(`insert into auth.users (id, email) values ('${uid}', '${email}')`);
  psql(`insert into public.platform_admins (user_id) values ('${uid}')`);
  psql(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
        values (gen_random_uuid(), '${uid}', 'Phone', 'totp', 'verified', now(), now(), 'DRILLSECRETAAAAA'),
               (gen_random_uuid(), '${uid}', 'Backup', 'totp', 'verified', now(), now(), 'DRILLSECRETBBBBB')`);
  step("synthetic admin has two verified factors", one(`select count(*) from auth.mfa_factors where user_id = '${uid}' and status = 'verified'`) === "2");

  const removed = one(`with d as (delete from auth.mfa_factors where user_id = '${uid}' returning 1) select count(*) from d`);
  step("factors deleted as postgres (runbook section 1, SQL path)", removed === "2");

  const auditId = one(`insert into public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
        values ('${uid}', 'sql', 'platform.mfa_break_glass', null, jsonb_build_object('reason', 'drill', 'factors_removed', ${removed}))
        returning id`);
  step("audit row written by hand (runbook section 2)", /^[0-9a-f-]{36}$/.test(auditId));

  const who = psql(`begin; set local role authenticated;
        select set_config('request.jwt.claims', json_build_object('sub', '${uid}', 'role', 'authenticated', 'aal', 'aal1')::text, true);
        select platform.whoami()::text; rollback;`);
  step("whoami reports 0 factors at aal1: the portal shows the MFA page (runbook section 3)", who.some((l) => l.includes('"verified_factors": 0')));
} finally {
  psql(`delete from public.platform_audit_log where actor_id = '${uid}' or payload ->> 'user_id' = '${uid}'`);
  psql(`delete from public.platform_admins where user_id = '${uid}'`);
  psql(`delete from auth.users where id = '${uid}'`);
  console.log("cleanup done");
}
