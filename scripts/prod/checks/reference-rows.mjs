/**
 * Readiness check `reference-rows` (V2-15 15-01, D-3): the reference data that migrations seed (000080-000086 and later) is
 * present: the plans (Standard, its trial, the AI add-on shown as coming soon), a Standard price, the entitlement keys and
 * plan entitlements, the single platform_settings row. On production the PO also loads the CDCI and diagnoses catalogues
 * with the existing scripts (agents never run them); the pasted verify output must show both non-empty.
 */
import { fail, localPsql, pass } from "./lib.mjs";

export const REFERENCE_SQL =
  "select (select count(*) from public.plans where code in ('standard', 'standard_trial', 'ai_assist'))::text, " +
  "(select count(*) from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'standard')::text, " +
  "(select count(*) from public.entitlement_keys)::text, (select count(*) from public.plan_entitlements)::text, " +
  "(select count(*) from public.platform_settings)::text";

const check = {
  id: "reference-rows",
  title: "Reference rows seeded by migrations are present",
  proves: ["supabase-prod (built from migrations; D-3 reference data)"],
  async local(ctx) {
    const [[plans, standardPrices, keys, entitlements, settings]] = localPsql(REFERENCE_SQL, ctx.root);
    const problems = [];
    if (plans !== "3") problems.push(`plans standard/standard_trial/ai_assist: ${plans} of 3`);
    if (Number(standardPrices) < 1) problems.push("no Standard price");
    if (Number(keys) < 1) problems.push("no entitlement keys");
    if (Number(entitlements) < 1) problems.push("no plan entitlements");
    if (settings !== "1") problems.push(`platform_settings rows: ${settings} (expected 1)`);
    return problems.length
      ? fail(problems.join("; "))
      : pass(`plans 3/3, Standard prices ${standardPrices}, entitlement keys ${keys}, plan entitlements ${entitlements}, settings row 1`);
  },
  pasted(ctx) {
    const v = ctx.verify;
    if (!v) return fail("verify.txt not pasted");
    const problems = [];
    if (v.reference_plans !== "3") problems.push(`reference_plans ${v.reference_plans ?? "missing"} (expected 3)`);
    if (!(Number(v.entitlement_keys) > 0)) problems.push("entitlement_keys missing or 0");
    if (!(Number(v.opd_diagnoses) > 0)) problems.push("opd_diagnoses catalogue not loaded (PO: scripts/seed-opd-diagnoses.ts pointed at production)");
    if (!(Number(v.cdci_medicines_search) > 0)) problems.push("CDCI catalogue not loaded (PO: scripts/seed-cdci.ts pointed at production)");
    return problems.length ? fail(problems.join("; ")) : pass("reference plans, entitlement keys and both catalogues present");
  },
};

export default check;
