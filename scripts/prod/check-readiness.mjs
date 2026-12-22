#!/usr/bin/env node
/**
 * Production readiness check (environments plan C8; V2-15 15-01; runbooks production-setup.md, PO-ACTIONS §6). Lists
 * what still blocks real patient data on production and exits 1 while anything does. Reads repository files and, with
 * `--origin`, the public health endpoints of the production app. No secret, no database, no environment file.
 *
 *   node scripts/prod/check-readiness.mjs [--origin https://app.thecliniqai.com]
 *
 * Repository checks:
 *   security-txt       public/.well-known/security.txt carries no `REPLACE-ME` placeholder (PO action 6.9);
 *   backup-gate        the fresh-backup gate before production migrations is built (scripts/prod/backup-gate.mjs
 *                      BACKUP_GATE_IMPLEMENTED; C9, decision D6) and .github/workflows/production.yml runs it enforcing
 *                      (not only `--advisory`), with no BACKUP-GATE-TODO marker left;
 *   bootstrap-sql      docs/runbooks/production-bootstrap.sql exists and still holds only placeholders (no UUID, no
 *                      Razorpay plan id was committed into it).
 * Live checks (`--origin`, a bare https origin):
 *   health             GET /api/health answers 200 with a 40-hex `release` and `region: bom1`;
 *   ready              GET /api/ready answers 200 with `status: ready`, `checks.database: ok`, `checks.schema: current`.
 * Output: one line per check, `PASS` or `FAIL` with the reason (statuses and field names only; bodies are never echoed).
 * Exit 0 = every check passed, 1 = at least one failed, 2 = usage.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BACKUP_GATE_IMPLEMENTED } from "./backup-gate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SECURITY_TXT = "public/.well-known/security.txt";
export const BOOTSTRAP_SQL = "docs/runbooks/production-bootstrap.sql";
export const PRODUCTION_WORKFLOW = ".github/workflows/production.yml";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RAZORPAY_PLAN_ID = /plan_[A-Za-z0-9]{8,}/;
const REQUEST_TIMEOUT_MS = 15_000;

/** @typedef {{ id: string, ok: boolean, detail: string }} Check */

/**
 * The repository checks.
 * @param {{ root?: string, backupGateImplemented?: boolean }} [options]
 * @returns {Check[]}
 */
export function repoChecks({ root = ROOT, backupGateImplemented = BACKUP_GATE_IMPLEMENTED } = {}) {
  const checks = [];
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      return null;
    }
  };
  const sec = read(SECURITY_TXT);
  if (sec === null) checks.push({ id: "security-txt", ok: false, detail: `${SECURITY_TXT} is missing` });
  else {
    const placeholders = sec.split("\n").filter((l) => !l.startsWith("#") && l.includes("REPLACE-ME")).length;
    checks.push({
      id: "security-txt",
      ok: placeholders === 0,
      detail: placeholders === 0 ? "no placeholder" : `${placeholders} line(s) still hold REPLACE-ME (PO action 6.9: contact and production domain)`,
    });
  }
  // C9: the gate is built and production.yml calls it (enforcing, not --advisory) with no BACKUP-GATE-TODO marker left.
  const workflow = read(PRODUCTION_WORKFLOW) ?? "";
  const wired = /^\s*run: node scripts\/prod\/backup-gate\.mjs\s*$/m.test(workflow) && !workflow.includes("BACKUP-GATE-TODO");
  checks.push({
    id: "backup-gate",
    ok: backupGateImplemented && wired,
    detail: !backupGateImplemented
      ? "production.yml runs the BACKUP-GATE-TODO warning hook, not a gate (C9 backups not built; D6: Google Cloud Storage asia-south1)"
      : wired
        ? "the fresh-backup gate runs before every production migration"
        : `${PRODUCTION_WORKFLOW} does not run the enforcing gate (node scripts/prod/backup-gate.mjs) or still holds BACKUP-GATE-TODO`,
  });
  const sql = read(BOOTSTRAP_SQL);
  if (sql === null) checks.push({ id: "bootstrap-sql", ok: false, detail: `${BOOTSTRAP_SQL} is missing` });
  else {
    const leaked = UUID.test(sql) || RAZORPAY_PLAN_ID.test(sql);
    checks.push({
      id: "bootstrap-sql",
      ok: !leaked,
      detail: leaked ? "holds a real-looking id; the committed file keeps <placeholders> only (fill a copy in the SQL editor)" : "placeholders only",
    });
  }
  return checks;
}

/** Problem with `origin` as the production origin, or null. */
export function originProblem(origin) {
  try {
    const u = new URL(origin);
    if (u.protocol !== "https:") return "must be https";
    if (u.origin !== origin) return "must be a bare origin (no path or trailing slash)";
    return null;
  } catch {
    return "is not a URL";
  }
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, { headers: { Accept: "application/json", "Cache-Control": "no-cache" }, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body: body && typeof body === "object" && !Array.isArray(body) ? body : null };
}

/**
 * The live checks against `origin`.
 * @param {string} origin
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<Check[]>}
 */
export async function liveChecks(origin, fetchImpl = fetch) {
  const checks = [];
  try {
    const h = await getJson(fetchImpl, `${origin}/api/health`);
    const release = h.body?.release;
    const region = h.body?.region;
    const problems = [];
    if (h.status !== 200) problems.push(`status ${h.status}`);
    if (typeof release !== "string" || !/^[0-9a-f]{40}$/.test(release)) problems.push("no 40-hex release");
    if (region !== "bom1") problems.push("region is not bom1");
    checks.push({ id: "health", ok: problems.length === 0, detail: problems.length ? problems.join(", ") : `release ${release}, region bom1` });
  } catch (e) {
    checks.push({ id: "health", ok: false, detail: `request failed (${e instanceof Error ? e.name : "error"})` });
  }
  try {
    const r = await getJson(fetchImpl, `${origin}/api/ready`);
    const problems = [];
    if (r.status !== 200) problems.push(`status ${r.status}`);
    if (r.body?.status !== "ready") problems.push("status is not ready");
    if (r.body?.checks?.database !== "ok") problems.push("checks.database is not ok");
    if (r.body?.checks?.schema !== "current") problems.push("checks.schema is not current");
    checks.push({ id: "ready", ok: problems.length === 0, detail: problems.length ? problems.join(", ") : "ready, database ok, schema current" });
  } catch (e) {
    checks.push({ id: "ready", ok: false, detail: `request failed (${e instanceof Error ? e.name : "error"})` });
  }
  return checks;
}

export function parseArgs(argv) {
  if (argv.length === 0) return { origin: null };
  if (argv.length === 2 && argv[0] === "--origin" && originProblem(argv[1]) === null) return { origin: argv[1] };
  return null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error("usage: node scripts/prod/check-readiness.mjs [--origin https://<production host>]");
    return 2;
  }
  const checks = repoChecks();
  if (args.origin) checks.push(...(await liveChecks(args.origin)));
  for (const c of checks) console.log(`check-readiness: ${c.ok ? "PASS" : "FAIL"} ${c.id}: ${c.detail}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`check-readiness: ${failed === 0 ? "READY" : `NOT READY (${failed} failing)`}${args.origin ? "" : " (repository checks only; add --origin for the live checks)"}`);
  return failed === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => process.exit(code));
}
