#!/usr/bin/env node
/**
 * G6 checklist generator (V2-15 15-06). Reads roadmap section 17.1 (UAT start) and writes the G6 checklist: every line with its
 * kind and status, then three separate lists: the PO actions in order (each with its runbook and verify command), the code-proved
 * lines (with the CI link) and the N/A lines (with the reason). It needs no database and reads no secrets or environment files.
 *
 *   node scripts/prod/g6-checklist.mjs [--ci-run <github run id>] [--sha <commit>] [--repo <owner/name>]
 *        [--verified <file.json>] [--readiness <file.json>] [--scribe-on] [--api-v1-on] [--out <file>]
 *
 * Line kinds:
 *   code         proved by CI: "proved (CI)" with --ci-run, else "pending CI run".
 *   po           a PO action: "PO action pending" until the PO's verification (--verified) or a readiness pass (--readiness).
 *   legal        the public legal pages (SUB-10): "D2 pending (PO)" until verified (PO ruling: C6 is not built while D2 is open).
 *   conditional  required only under a condition the PO decides (the AI scribe on at UAT start, D4): "N/A unless scribe on" and not a
 *                blocker by default; with --scribe-on it becomes a PO action.
 *   decision     the PO's own decision (go/no-go): "PO decision pending" until verified.
 * A code line may also carry a PO action (e.g. migrations are code-proved, running production-migrate is the PO's); those PO actions
 * are listed with the others, and such a line stays open ("proved (CI); PO part pending") until its PO action is done. The /api/v1 vendor DPA is conditional on --api-v1-on (X2).
 *
 * --verified: a JSON object { "<rule id>": "<text the PO pasted: IDs and dates only>" }; marks that rule's PO action done.
 * --readiness: the production readiness checker's machine-readable output (lane C1, scripts/prod/check-readiness.mjs), either an
 *   array or { "checks": [...] } of { "line": "<rule id>", "status": "pass" | "fail" | "warn" | "skip", "evidence": "<short text>" },
 *   or the checker's own `--json` output ({ "results": [{ id, status, detail, proves }] }, mapped per rule by `proves`).
 *   A pass marks the rule's PO action done (readiness); a fail marks the line FAILING (a blocker); warn and skip change nothing but are
 *   shown. An entry whose `line` is not a rule id is listed under "Readiness entries not mapped", never dropped.
 * Pasted and readiness text that looks like a secret (long token-like strings, key prefixes) or an e-mail address is refused.
 * The generator never marks a PO line done by itself.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROADMAP = path.join(ROOT, "docs/v2/V2_MASTER_ROADMAP.md");
const READINESS = "node scripts/prod/check-readiness.mjs (C1; see docs/runbooks/production-setup.md)";

const SCRIBE = { flag: "scribeOn", na: "N/A unless scribe on", reason: "required only if the scribe is switched on at UAT start (D4); pass --scribe-on" };
const API_V1 = { flag: "apiV1On", na: "N/A unless /api/v1 on", reason: "required only if /api/v1 is enabled for any UAT clinic (X2); pass --api-v1-on" };

/**
 * Rules map a 17.1 line (by a regex over its text) to how it is proved. First match wins. `po.order` follows NEXT-PHASES-PLAN §3.
 */
export const RULES = [
  { id: "sec-sev", re: /Security verification done/, kind: "code", runbook: "V2-14 14-VERIFICATION.md", verify: "open Critical/High in the V2-14 report is 0 (phase-evidence)",
    po: { order: 16, action: "G5 sign-off: the risk register and the 5-minute staging header and Realtime checks", runbook: "14-PLAN (14-P1, 14-P3)", verify: "PO records the G5 approval" } },
  { id: "secret-rotation", re: /Mandatory \(C49\)/, kind: "po",
    po: { order: 2, action: "Rotate or revoke every non-test secret, revoke SUPABASE_ACCESS_TOKEN, fill the rotation log", runbook: "docs/ops/secret-rotation.md", verify: "node scripts/prod/secret-inventory.mjs --vercel --github-secrets (names only), then the smoke check per row" } },
  { id: "api-v1", re: /ADR-0005 at go-live/, kind: "code", runbook: "15-01 production env schema (X2)", verify: "the /api/v1 default-off test (tests/prod, C1) and the API-key scope tests in CI",
    po: { order: 15, action: "Voice-bot vendor DPA and residency check, then switch /api/v1 on for that clinic only", runbook: "VERIFICATION_LOG PO-16 update (2026-11-15)", verify: "DPA date recorded; per-clinic switch on for that clinic only", condition: API_V1 } },
  { id: "headers", re: /Security headers \+ CSP/, kind: "code", runbook: "V2-14 evidence", verify: "security header and CSP tests in CI" },
  { id: "policies", re: /Privacy notice, Terms/, kind: "legal", runbook: "SUB-10; D2", verify: "open each public page on production",
    po: { order: 1, action: "Decide D2 (in-app or own site), approve the Terms, Privacy, Refund, Pricing and Contact copy, start Razorpay KYC, approve the retention schedule", runbook: "SUB-10; docs/runbooks/razorpay-live.md", verify: "each public page opens on production; retention approval recorded in chat" } },
  { id: "incident", re: /Incident runbook/, kind: "code", runbook: "docs/runbooks/incident.md", verify: "incident runbook with the CERT-In and DPDP templates in the repo",
    po: { order: 11, action: "security.txt contact and expiry; the CERT-In channel in incident.md section 8", runbook: "public/.well-known/security.txt, docs/runbooks/incident.md", verify: `${READINESS} fails while REPLACE-ME remains` } },
  { id: "supabase-prod", re: /New production Supabase project/, kind: "po",
    po: { order: 4.1, action: "Supabase production: new organisation, Free project in Mumbai, settings, hosted auth (MFA, Turnstile), Realtime public off, private buckets", runbook: "docs/runbooks/production-setup.md", verify: "production-setup.md verify block" } },
  { id: "frontend", re: /Front end deployed by the PO/, kind: "po",
    po: { order: 5, action: "Vercel production: bom1, env vars per the schema, Skew Protection, the domain", runbook: "docs/runbooks/production-setup.md (Vercel)", verify: `${READINESS} against the production URL` } },
  { id: "ft02", re: /FT-02 live for production/, kind: "po",
    po: { order: 4.3, action: "AWS backup stack in ap-south-1: two consecutive dumps and a failure-alert test", runbook: "docs/ops/backup-restore.md sections 2-3 (production)", verify: "two scheduled CodeBuild archives + an on-demand build (ops.backup_runs ok rows), the FORCE_FAIL alert e-mail received, the IAM simulation (writer cannot read or delete)" } },
  { id: "upgrade-rb", re: /Upgrade runbook \(FT-08\)/, kind: "code", runbook: "docs/runbooks/free-tier-upgrade.md", verify: "runbook present in the repo",
    po: { order: 12.1, action: "Put the planned upgrade date (UAT exit) and the early-upgrade triggers on the calendar", runbook: "docs/runbooks/free-tier-upgrade.md", verify: "PO confirms the calendar entry (date only)" } },
  { id: "migrations", re: /Approval-gated migrations/, kind: "code", runbook: "docs/runbooks/production-migrate.md", verify: "production-migrate workflow policy test and the from-scratch migration CI job",
    po: { order: 4.2, action: "Run and approve production-migrate, then production-bootstrap.sql; load the CDCI and diagnoses catalogues", runbook: "docs/runbooks/production-migrate.md, docs/runbooks/production-bootstrap.sql", verify: `${READINESS}: migration head equals the expected migration; the bootstrap verify block` } },
  { id: "scheduler", re: /Scheduler \(pg_cron\) live/, kind: "po",
    po: { order: 10, action: "Production alert drill: queue lag, dead letters, lifecycle, reconcile and retention alerts fire and clear", runbook: "docs/runbooks/alerts.md", verify: "node scripts/ops/alert-drill.mjs --print (C2), then the pg_cron verify query" } },
  { id: "observability", re: /Error tracking/, kind: "po",
    po: { order: 10.1, action: "Uptime monitors on /api/health and /api/ready", runbook: "docs/runbooks/uptime.md", verify: "two monitors green for 24 h (screenshot with no token-bearing URLs)" } },
  { id: "restore", re: /Restore drill passed/, kind: "po",
    po: { order: 4.4, action: "G6 restore drill on the post-bootstrap synthetic production dump", runbook: "docs/runbooks/restore-drill.md", verify: "drill evidence JSON (scripts/ops/restore-drill.mjs, C3): RPO <= 12 h, RTO recorded, pgTAP green" } },
  { id: "email", re: /Resend production domain|SES production access/, kind: "po",
    po: { order: 6, action: "Resend production (not SES, X1): domain DKIM/SPF/DMARC, key, Send Email hook; receive one signup code", runbook: "docs/runbooks/email-production.md", verify: "node scripts/prod/verify-email.mjs (C2) on the pasted DNS and Resend output" } },
  { id: "razorpay-live", re: /Razorpay in \*\*live mode\*\*/, kind: "po",
    po: { order: 7, action: "Razorpay live: KYC done, keys, webhook secret, the live Standard plan (176882 paise) via the bootstrap SQL, live webhook verified", runbook: "docs/runbooks/razorpay-live.md", verify: "node scripts/prod/verify-webhook-delivery.mjs (C2): signature_valid true; or the comp fallback in writing" } },
  { id: "mandate-live", re: /real ₹5 mandate/, kind: "po",
    po: { order: 7.1, action: "Rs 5 UPI and card mandates with auto-refund, the cancel test, one live uat redemption with deferred start_at", runbook: "docs/runbooks/razorpay-live.md section 4", verify: "provider ids only in 15-LIVE-PAYMENTS-CHECKLIST.md" } },
  { id: "mandate-pwa", re: /installed PWA/, kind: "po",
    po: { order: 13.1, action: "R12: the mandate flow from the installed PWA on Android and iOS", runbook: ".planning/phases/15-production-readiness-uat-launch/15-DEVICE-RUN.md R12", verify: "scored by an isolated reviewer agent" } },
  { id: "lifecycle", re: /Lifecycle transitions/, kind: "code", runbook: "V2-13b/13c evidence", verify: "staging time-travel specs in CI" },
  { id: "uat-campaign", re: /`uat` campaign/, kind: "po",
    po: { order: 12, action: "Set the UAT exit date (SUB-D11), recruit 5 clinics, run uat-campaign.sql, send the invites", runbook: "docs/runbooks/uat.md, docs/runbooks/uat-campaign.sql", verify: "the script's counts: codes_written_to_csv = codes_in_database = number of clinics (counts only)" } },
  { id: "admin", re: /Platform admin bootstrapped/, kind: "po",
    po: { order: 9, action: "Platform admin on production: a dedicated identity, two TOTP factors, one break-glass drill", runbook: "docs/runbooks/platform-admin-bootstrap.md", verify: "two aal2 factors enrolled; the break-glass drill row in the audit log" } },
  { id: "ai-vertex", re: /Vertex/, kind: "conditional", condition: SCRIBE, runbook: ".planning/PO-ACTIONS.md section 9", verify: "Vertex region and logging settings, budget alert, kill-switch drill, L3 eval report",
    po: { order: 14, action: "AI: Vertex asia-south1, logging off, budget alert and quota, kill-switch drill, L3 eval", runbook: ".planning/PO-ACTIONS.md section 9", verify: "kill-switch drill record and the L3 eval report", condition: SCRIBE } },
  { id: "ai-labels", re: /AI shown as/, kind: "code", runbook: "V2-12 evidence", verify: "AI coming-soon and preview-label specs in CI (the preview duration and opt-in parts apply only if the scribe is on at UAT start, D4)" },
  { id: "release-criteria", re: /TEST_STRATEGY §9|Nightly lane green/, kind: "code", nightly: true, runbook: "phase-evidence.mjs output", verify: "nightly run ids, 7 consecutive green" },
  { id: "perf", re: /k6 at go-live load/, kind: "code", nightly: true, runbook: "15-05 nightly k6 and LHCI", verify: "nightly run ids; LHCI and route budgets blocking in CI" },
  { id: "devices", re: /Real-device checklist/, kind: "po",
    po: { order: 13, action: "Real devices: R1-R15 on 4 devices, including a low-end Android", runbook: ".planning/phases/15-production-readiness-uat-launch/15-DEVICE-RUN.md", verify: "reviewer-agent score file over the PO's notes" } },
  { id: "role-matrix", re: /Role matrix/, kind: "code", runbook: "V2-05..V2-08 authz tests", verify: "authz matrix and role e2e specs in CI",
    po: { order: 12.2, action: "Own test clinic on production: owner signup with a code, one staff invite received", runbook: "docs/runbooks/uat.md section 3", verify: "signup code and invite e-mail received (dates only)" } },
  { id: "msg91", re: /MSG91 appointment-reminder/, kind: "po",
    po: { order: 8, action: "MSG91: appointment-reminder templates approved; production provider and webhook secret configured", runbook: "docs/runbooks/uat.md section 1", verify: `template approval status in MSG91; ${READINESS} lists the real provider` } },
  { id: "release-docs", re: /Release notes, an in-app help/, kind: "code", runbook: "docs/release-notes/v2.0.md (known gaps, rollback plan), /help, docs/uat/tester-guide.md", verify: "tests/e2e/help/help.spec.ts and uat_help_support.test.sql in CI",
    po: { order: 12.3, action: "Set the support contact and the UAT feedback link shown on /help", runbook: "docs/runbooks/production-bootstrap.sql (platform.set_support_settings)", verify: "open /help as any clinic user: the e-mail, phone and feedback link show" } },
  { id: "go-no-go", re: /UAT clinics, success metrics/, kind: "decision", runbook: "this checklist", verify: "PO records the go or no-go in chat",
    po: { order: 17, action: "Record the UAT clinics, success metrics and the UAT-start go/no-go", runbook: "docs/uat/campaign-guide.md section 4", verify: "PO's dated decision in chat" } },
];

const SECRETISH = [/[A-Za-z0-9_\-]{32,}/, /\b(rzp_(live|test)_|sk_|eyJ|AKIA|re_)[A-Za-z0-9]/, /[^\s@]+@[^\s@]+\.[^\s@]+/];

export function refuseSecretish(text) {
  return SECRETISH.some((re) => re.test(text));
}

export function parseSection(md) {
  const start = md.indexOf("### 17.1 UAT start (G6)");
  const end = md.indexOf("### 17.2", start);
  if (start < 0 || end < 0) throw new Error("section_17_1_not_found");
  const lines = md.slice(start, end).split(/\r?\n/);
  const items = [];
  let group = "";
  for (const l of lines) {
    const g = /^\*\*(.+)\*\*\s*$/.exec(l.trim());
    if (g) group = g[1];
    const m = /^- \[[ x]\]\s+(.*)$/.exec(l);
    if (m) items.push({ group, text: m[1] });
  }
  return items;
}

export function classify(item) {
  const rule = RULES.find((r) => r.re.test(item.text));
  return (
    rule ?? {
      id: "unmapped",
      kind: "po",
      runbook: "none yet",
      verify: "add a rule in scripts/prod/g6-checklist.mjs",
      po: { order: 999, action: "Unmapped 17.1 line: add a rule", runbook: "none yet", verify: "add a rule in scripts/prod/g6-checklist.mjs" },
    }
  );
}

const READINESS_STATUSES = new Set(["pass", "fail", "warn", "skip"]);

const CHECKER_STATUS = { pass: "pass", fail: "fail", info: "skip" };

/**
 * PR-3 integration: `check-readiness.mjs --json` prints { results: [{ id, status: pass|fail|info, detail, proves: ["<rule id> (…)"] }] }.
 * Each check counts for every rule it proves (the rule id is the text before " ("); per rule a fail wins, then pass, then skip.
 * Only check ids become evidence (never the detail text, which can quote pasted output).
 */
function parseCheckerResults(results) {
  if (results.length === 0) throw new Error("readiness_format");
  const rank = { fail: 3, pass: 2, skip: 1 };
  const out = new Map();
  for (const r of results) {
    const status = r && CHECKER_STATUS[r.status];
    if (!r || typeof r.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(r.id) || !status || !Array.isArray(r.proves)) {
      throw new Error("readiness_format");
    }
    for (const p of r.proves) {
      const line = typeof p === "string" ? p.split(" (")[0].trim() : "";
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(line)) throw new Error("readiness_format");
      const prev = out.get(line);
      if (!prev || rank[status] > rank[prev.status]) out.set(line, { status, evidence: `check ${r.id}` });
      else if (rank[status] === rank[prev.status] && prev.evidence.length < 150) prev.evidence += `, ${r.id}`;
    }
  }
  return out;
}

/** Normalises the readiness checker's output; refuses a malformed entry or secret-shaped evidence. */
export function parseReadiness(raw) {
  if (raw && !Array.isArray(raw) && Array.isArray(raw.results)) return parseCheckerResults(raw.results);
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.checks) ? raw.checks : null;
  if (!list) throw new Error("readiness_format");
  const out = new Map();
  for (const e of list) {
    if (!e || typeof e.line !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(e.line) || !READINESS_STATUSES.has(e.status)) {
      throw new Error("readiness_format");
    }
    const evidence = typeof e.evidence === "string" ? e.evidence : "";
    if (evidence.length > 200 || refuseSecretish(evidence)) throw new Error("readiness_evidence_looks_secret");
    out.set(e.line, { status: e.status, evidence });
  }
  return out;
}

const conditionOn = (condition, opts) => !condition || Boolean(opts[condition.flag]);

/** The status of one 17.1 line and of its PO action (if any). */
export function lineStatus(rule, opts) {
  const verified = opts.verified ?? {};
  const readiness = opts.readiness ?? new Map();
  const r = readiness.get(rule.id);
  const pasted = verified[rule.id];
  let line;
  if (r?.status === "fail") line = "FAILING (readiness)";
  else if (rule.kind === "code") line = opts.ciRun ? "proved (CI)" : "pending CI run";
  else if (rule.kind === "conditional" && !conditionOn(rule.condition, opts)) line = rule.condition.na;
  else if (pasted) line = "done (PO verified)";
  else if (r?.status === "pass") line = "done (readiness)";
  else if (rule.kind === "legal") line = "D2 pending (PO)";
  else if (rule.kind === "decision") line = "PO decision pending";
  else line = "PO action pending";

  let po = null;
  if (rule.po) {
    if (!conditionOn(rule.po.condition, opts)) po = rule.po.condition.na;
    else if (r?.status === "fail") po = "FAILING (readiness)";
    else if (pasted) po = "done (PO verified)";
    else if (r?.status === "pass") po = "done (readiness)";
    else if (rule.kind === "legal") po = "D2 pending (PO)";
    else po = "pending";
  }
  // A line that needs nightly runs (on feature/v2, after merge) is not proved by a PR's CI run alone: it stays open until the
  // nightly run ids are pasted (--verified "<rule id>": "<run ids>").
  if (rule.nightly && line.startsWith("proved (CI)") && !pasted) line = "CI gate in place; nightly evidence pending";
  else if (rule.nightly && line.startsWith("proved (CI)") && pasted) line = "proved (CI + nightly run ids)";
  // A code line whose PO part is still open is not done: "proved (CI); PO part pending".
  if (rule.kind === "code" && po && !po.startsWith("done") && !po.startsWith("N/A") && !line.startsWith("FAILING")) line = `${line}; PO part ${po}`;
  return { line, po };
}

const cell = (s) => String(s).replace(/\|/g, "/").replace(/\s+/g, " ").slice(0, 220);
const isDone = (s) => (s.startsWith("done") || s.startsWith("proved")) && !s.includes("PO part");
const isNa = (s) => s.startsWith("N/A");

export function render(items, opts) {
  for (const v of Object.values(opts.verified ?? {})) {
    if (refuseSecretish(String(v))) throw new Error("verification_text_looks_secret");
  }
  const rows = items.map((it, i) => {
    const rule = classify(it);
    return { n: i + 1, it, rule, ...lineStatus(rule, opts) };
  });
  const ciLink = opts.ciRun ? `https://github.com/${opts.repo ?? "<owner>/<repo>"}/actions/runs/${opts.ciRun}` : null;
  const counts = { done: 0, open: 0, na: 0 };
  for (const r of rows) {
    if (isDone(r.line)) counts.done++;
    else if (isNa(r.line)) counts.na++;
    else counts.open++;
  }

  const out = [];
  out.push("# G6 checklist (UAT start), generated");
  out.push("");
  out.push(`Generated by scripts/prod/g6-checklist.mjs from roadmap section 17.1. Commit: ${opts.sha ?? "not given"}. CI run: ${ciLink ?? "not given"}.`);
  out.push(
    `Scribe on at UAT start: ${opts.scribeOn ? "yes" : "no (AI/Vertex lines N/A)"}. /api/v1 on for a UAT clinic: ${opts.apiV1On ? "yes" : "no"}. ` +
      `Readiness input: ${opts.readiness ? `${opts.readiness.size} entries` : "not given"}.`,
  );
  out.push("A code line is proved only by CI; a PO line only by the PO's pasted verification or a readiness pass. G6 is the PO's go/no-go.");
  out.push("");
  out.push(`Totals: ${counts.done} done, ${counts.open} open (blocking), ${counts.na} N/A, of ${rows.length} lines.`);
  out.push("");

  out.push("## PO actions, in order");
  out.push("");
  out.push("Each is done only by the PO. Run the verify command and paste IDs and dates only (never secrets, codes or e-mail addresses).");
  out.push("");
  out.push("| Order | Action | 17.1 line | Status | Runbook | Verify |");
  out.push("|---|---|---|---|---|---|");
  const actions = rows.filter((r) => r.rule.po).sort((a, b) => a.rule.po.order - b.rule.po.order || a.n - b.n);
  actions.forEach((r, i) => {
    const why = r.rule.po.condition && isNa(r.po) ? ` (${r.rule.po.condition.reason})` : "";
    out.push(`| ${i + 1} | ${cell(r.rule.po.action)} | #${r.n} | ${cell(r.po + why)} | ${cell(r.rule.po.runbook)} | ${cell(r.rule.po.verify)} |`);
  });
  out.push("");

  out.push("## Code-proved lines");
  out.push("");
  out.push("| # | Line | Status | Evidence | Verify |");
  out.push("|---|---|---|---|---|");
  for (const r of rows.filter((x) => x.rule.kind === "code")) {
    out.push(`| ${r.n} | ${cell(r.it.text).slice(0, 120)} | ${r.line} | ${ciLink ?? "CI run not given"} | ${cell(r.rule.verify)} |`);
  }
  out.push("");

  out.push("## N/A lines");
  out.push("");
  const naRows = rows.filter((r) => isNa(r.line));
  if (naRows.length === 0) out.push("None.");
  else {
    out.push("| # | Line | Status | Reason |");
    out.push("|---|---|---|---|");
    for (const r of naRows) out.push(`| ${r.n} | ${cell(r.it.text).slice(0, 120)} | ${r.line} | ${cell(r.rule.condition.reason)} |`);
  }
  out.push("");

  out.push("## Every line");
  out.push("");
  out.push("| # | Group | Line | Kind | Status | Runbook | Verify | PO verification / readiness |");
  out.push("|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const rd = opts.readiness?.get(r.rule.id);
    const note = [opts.verified?.[r.rule.id], rd ? `readiness ${rd.status}${rd.evidence ? `: ${rd.evidence}` : ""}` : ""].filter(Boolean).join("; ");
    out.push(
      `| ${r.n} | ${cell(r.it.group)} | ${cell(r.it.text)} | ${r.rule.kind} | ${r.line} | ${cell(r.rule.runbook ?? r.rule.po?.runbook ?? "")} | ` +
        `${cell(r.rule.verify ?? r.rule.po?.verify ?? "")} | ${cell(note)} |`,
    );
  }
  const ids = new Set(RULES.map((r) => r.id));
  const unmapped = opts.readiness ? [...opts.readiness.keys()].filter((id) => !ids.has(id)) : [];
  if (unmapped.length) {
    out.push("");
    out.push("## Readiness entries not mapped to a 17.1 line");
    out.push("");
    for (const id of unmapped) {
      const rd = opts.readiness.get(id);
      out.push(`- ${id}: ${rd.status}${rd.evidence ? ` (${cell(rd.evidence)})` : ""}`);
    }
  }
  return out.join("\n");
}

function defaultRepo() {
  if (process.env.GITHUB_REPOSITORY && /^[\w.-]+\/[\w.-]+$/.test(process.env.GITHUB_REPOSITORY)) return process.env.GITHUB_REPOSITORY;
  try {
    const url = execFileSync("git", ["-C", ROOT, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(\.git)?$/.exec(url);
    return m ? m[1] : undefined;
  } catch {
    return undefined;
  }
}

function readJson(file) {
  if (path.basename(file).startsWith(".env")) throw new Error("env_files_are_never_read");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function main(argv) {
  const o = {};
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === "--ci-run") o.ciRun = argv[++k];
    else if (a === "--sha") o.sha = argv[++k];
    else if (a === "--repo") o.repo = argv[++k];
    else if (a === "--verified") o.verifiedFile = argv[++k];
    else if (a === "--readiness") o.readinessFile = argv[++k];
    else if (a === "--out") o.out = argv[++k];
    else if (a === "--scribe-on") o.scribeOn = true;
    else if (a === "--api-v1-on") o.apiV1On = true;
    else throw new Error("unknown_argument");
  }
  if (o.ciRun && !/^\d{6,15}$/.test(o.ciRun)) throw new Error("bad_ci_run");
  if (o.sha && !/^[0-9a-f]{7,40}$/.test(o.sha)) throw new Error("bad_sha");
  if (o.repo && !/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error("bad_repo");
  const verified = o.verifiedFile ? readJson(o.verifiedFile) : {};
  if (!verified || typeof verified !== "object" || Array.isArray(verified)) throw new Error("verified_format");
  const readiness = o.readinessFile ? parseReadiness(readJson(o.readinessFile)) : undefined;
  const md = render(parseSection(fs.readFileSync(ROADMAP, "utf8")), {
    ciRun: o.ciRun,
    sha: o.sha,
    repo: o.repo ?? (o.ciRun ? defaultRepo() : undefined),
    verified,
    readiness,
    scribeOn: o.scribeOn,
    apiV1On: o.apiV1On,
  });
  if (o.out) fs.writeFileSync(o.out, md + "\n");
  return md;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.stdout.write(main(process.argv.slice(2)) + "\n");
  } catch (e) {
    const code = e instanceof Error && /^[a-z0-9_]+$/.test(e.message) ? e.message : "refused";
    process.stderr.write(`g6-checklist refused: ${code}\n`);
    process.exit(2);
  }
}
