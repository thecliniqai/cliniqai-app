#!/usr/bin/env node
/**
 * Production readiness checker (V2-15 15-01 tracer; 15-PLAN "Shared rules": no script connects to a hosted project from an
 * agent session).
 *
 *   node scripts/prod/check-readiness.mjs --local [--json]
 *       Runs the production-tier checks against THIS build and the LOCAL Supabase stack (docker exec into the container
 *       named by supabase/config.toml; no URL, no password, no network). Prints which roadmap §17.1 lines it proves.
 *   node scripts/prod/check-readiness.mjs --print
 *       Prints, for the PO, the read-only verify SQL to run in the production SQL editor and the /api/ready command, and
 *       where to save their output. Connects to nothing.
 *   node scripts/prod/check-readiness.mjs --pasted <dir> [--json]
 *       Evaluates the PO's pasted outputs in <dir>: `verify.txt` (the verify SQL's `key|value` rows) and `ready.json` (the
 *       /api/ready body). Refuses a file that looks like it holds a secret, a key or an e-mail address. Connects to nothing.
 *
 * Checks live in scripts/prod/checks/*.mjs (one module each: id, title, proves, local(ctx), pasted(ctx)); later plans add
 * theirs to CHECKS below. A check result is pass | fail | info; any fail exits 1.
 * Exit 0 = every check passed or is informational, 1 = at least one check failed, 2 = usage, refused input or a check error.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";
import apiV1 from "./checks/api-v1-default-off.mjs";
import devShortcuts from "./checks/dev-shortcuts.mjs";
import environmentRow from "./checks/environment-row.mjs";
import envSchema from "./checks/env-schema.mjs";
import { ROOT } from "./checks/lib.mjs";
import migrateWorkflow from "./checks/migrate-workflow.mjs";
import migrationsCurrent from "./checks/migrations-current.mjs";
import planIds from "./checks/plan-ids.mjs";
import razorpayKeyMode from "./checks/razorpay-key-mode.mjs";
import referenceRows from "./checks/reference-rows.mjs";
import securityTxt from "./checks/security-txt.mjs";

export const CHECKS = [envSchema, devShortcuts, apiV1, razorpayKeyMode, referenceRows, environmentRow, planIds, migrationsCurrent, migrateWorkflow, securityTxt];

/** The read-only verify query the PO runs in the production SQL editor (ids and counts only, never PHI or secrets). */
export const VERIFY_SQL = `-- clinicOS production readiness verify (read-only; counts, flags and versions only). Paste the result rows,
-- one "key|value" per line, into <dir>/verify.txt.
select k || '|' || v from (
  select 1 o, 'environment' k, (select environment from public.platform_settings where id) v
  union all select 2, 'guard_triggers', (select count(*) from pg_trigger where tgname in ('plan_prices_production_guard', 'platform_settings_environment_guard') and tgenabled = 'O')::text
  union all select 3, 'api_v1_enabled', (select api_v1_enabled from public.platform_settings where id)::text
  union all select 4, 'api_v1_clinics_enabled', (select count(*) from public.tenant_api_settings where api_enabled)::text
  union all select 5, 'latest_migration', (select max(version) from supabase_migrations.schema_migrations)
  union all select 6, 'reference_plans', (select count(*) from public.plans where code in ('standard', 'standard_trial', 'ai_assist'))::text
  union all select 7, 'entitlement_keys', (select count(*) from public.entitlement_keys)::text
  union all select 8, 'standard_live_plan_ids', (select count(*) from public.plan_prices pp join public.plans p on p.id = pp.plan_id
      where p.code = 'standard' and pp.provider_plan_id is not null and not private.provider_plan_id_looks_test(pp.provider_plan_id)
        and pp.active_from <= now() and (pp.active_until is null or pp.active_until > now()))::text
  union all select 9, 'test_like_plan_ids', (select count(*) from public.plan_prices where private.provider_plan_id_looks_test(provider_plan_id))::text
  union all select 10, 'ai_plan_ids', (select count(*) from public.plan_prices pp join public.plans p on p.id = pp.plan_id
      where p.category = 'ai' and pp.provider_plan_id is not null)::text
  union all select 11, 'opd_diagnoses', (select count(*) from public.opd_diagnoses)::text
  union all select 12, 'cdci_medicines_search', (select count(*) from public.cdci_medicines_search)::text
) rows order by o;`;

const SECRETISH = [
  /\b(rzp_(live|test)_|sb_secret_|sb_publishable_|re_[A-Za-z0-9]{8}|whsec_|AKIA[0-9A-Z]{8}|eyJ[A-Za-z0-9_-]{10})/,
  /postgres(ql)?:\/\/[^\s]*@/i,
  /[^\s@|"]+@[^\s@|"]+\.[A-Za-z]{2,}/,
  /\b[A-Za-z0-9+/_-]{40,}\b/,
];

/** True when pasted text looks like it carries a secret, a key, a connection string or an e-mail address. */
export function looksSecret(text) {
  return SECRETISH.some((re) => re.test(text));
}

/** `key|value` lines of verify.txt (psql/SQL-editor output; header, borders and blank lines ignored). */
export function parseVerify(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim().replace(/^\|\s*/, "").replace(/\s*\|$/, "");
    const m = /^([a-z_][a-z0-9_]*)\s*\|\s*([A-Za-z0-9_.:-]*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function printForPo() {
  return [
    "Production readiness: run these yourself (agents never connect to production). Paste only the outputs below.",
    "",
    "1. In the production Supabase SQL editor, run (read-only):",
    "",
    VERIFY_SQL,
    "",
    "   Save the result rows as <dir>/verify.txt.",
    "",
    "2. From any machine: curl -s https://<production-domain>/api/ready > <dir>/ready.json",
    "   (the body holds states only: no key, no secret, no patient data).",
    "",
    "3. node scripts/prod/check-readiness.mjs --pasted <dir>",
    "",
  ].join("\n");
}

async function loadContext(mode, dir) {
  const envLib = await tsImport("../../lib/env.ts", import.meta.url);
  const { galleryEnabled } = await tsImport("../../lib/dev/gallery.ts", import.meta.url);
  const { EXPECTED_MIGRATION } = await tsImport("../../app/api/ready/expected-migration.ts", import.meta.url);
  const ctx = { root: ROOT, envLib, galleryEnabled, expectedMigration: EXPECTED_MIGRATION, now: new Date(), verify: null, ready: null };
  if (mode === "pasted") {
    const verifyFile = path.join(dir, "verify.txt");
    const readyFile = path.join(dir, "ready.json");
    for (const file of [verifyFile, readyFile]) {
      if (fs.existsSync(file) && looksSecret(fs.readFileSync(file, "utf8"))) {
        throw new UsageError(`${path.basename(file)} looks like it holds a secret, key, connection string or e-mail address: refused (paste counts and states only)`);
      }
    }
    if (fs.existsSync(verifyFile)) ctx.verify = parseVerify(fs.readFileSync(verifyFile, "utf8"));
    if (fs.existsSync(readyFile)) {
      try {
        ctx.ready = JSON.parse(fs.readFileSync(readyFile, "utf8"));
      } catch {
        throw new UsageError("ready.json is not JSON");
      }
    }
  }
  return ctx;
}

class UsageError extends Error {}

/** Runs every check in `mode` ("local" | "pasted"). Returns [{ id, title, proves, status, detail }]. */
export async function runChecks(mode, { dir, only } = {}) {
  const ctx = await loadContext(mode, dir);
  const results = [];
  for (const check of CHECKS) {
    if (only && !only.includes(check.id)) continue;
    let r;
    try {
      r = mode === "local" ? await check.local(ctx) : await check.pasted(ctx);
    } catch (e) {
      r = { status: "fail", detail: `check error: ${e instanceof Error ? e.message.split("\n")[0] : "unknown"}` };
    }
    results.push({ id: check.id, title: check.title, proves: check.proves, ...r });
  }
  return results;
}

export function render(results, mode) {
  const lines = [`Production readiness (${mode === "local" ? "--local: this build + the local stack" : "--pasted: PO outputs"})`, ""];
  for (const r of results) lines.push(`${r.status.toUpperCase().padEnd(4)}  ${r.id.padEnd(20)} ${r.detail}`);
  const proved = [...new Set(results.filter((r) => r.status === "pass").flatMap((r) => r.proves))];
  const open = [...new Set(results.filter((r) => r.status === "fail").flatMap((r) => r.proves))];
  lines.push("", "§17.1 lines this run proves (by G6-checklist id):", ...(proved.length ? proved.map((p) => `  - ${p}`) : ["  (none)"]));
  if (open.length) lines.push("", "§17.1 lines with a failing check:", ...open.map((p) => `  - ${p}`));
  const failed = results.filter((r) => r.status === "fail").length;
  lines.push("", failed ? `RESULT: ${failed} check(s) failed` : "RESULT: all checks passed");
  return lines.join("\n");
}

const USAGE = "usage: node scripts/prod/check-readiness.mjs (--local | --print | --pasted <dir>) [--json]";

async function main(argv) {
  const json = argv.includes("--json");
  const rest = argv.filter((a) => a !== "--json");
  if (rest.length === 1 && rest[0] === "--print") {
    process.stdout.write(`${printForPo()}\n`);
    return 0;
  }
  let mode;
  let dir;
  if (rest.length === 1 && rest[0] === "--local") mode = "local";
  else if (rest.length === 2 && rest[0] === "--pasted" && !rest[1].startsWith("-")) {
    mode = "pasted";
    dir = path.resolve(rest[1]);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      console.error(`check-readiness: ${rest[1]} is not a directory`);
      return 2;
    }
  } else {
    console.error(USAGE);
    return 2;
  }
  let results;
  try {
    results = await runChecks(mode, { dir });
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`check-readiness: ${e.message}`);
      return 2;
    }
    throw e;
  }
  process.stdout.write(json ? `${JSON.stringify({ mode, results }, null, 2)}\n` : `${render(results, mode)}\n`);
  return results.some((r) => r.status === "fail") ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`check-readiness: ${e instanceof Error ? e.message.split("\n")[0] : "error"}`);
      process.exit(2);
    },
  );
}
