#!/usr/bin/env node
/**
 * Alert drill (V2-15 15-03; roadmap 17.1 "queue-lag and dead-letter alerts tested by a drill"; docs/runbooks/alerts.md).
 *
 * Fires each alert once and clears it, with synthetic rows only, through the real evaluator (`ops.evaluate_alerts()`,
 * migration 000039: an alert opens when its rule fires and resolves after two clean evaluations):
 *
 *   | Alert (rule)          | Rule function (migration)                    | Synthetic condition (marker)                                  |
 *   |-----------------------|----------------------------------------------|---------------------------------------------------------------|
 *   | queue_lag             | ops.alert_rule_queue_lag (000039)            | 20 `done` ops.jobs claimed 10 min after run_at (`drill.alert_drill`, dedupe `alert-drill:queue_lag:*`) |
 *   | dead_letter           | ops.alert_rule_dead_letter (000039)          | 1 `dead` ops.jobs row (`drill.alert_drill`, dedupe `alert-drill:dead_letter:*`) |
 *   | backup_stale (failure)| ops.alert_rule_backup_stale (000039)         | 1 `failed` ops.backup_runs row, error_code `alert_drill`       |
 *   | billing_divergence    | ops.alert_rule_billing_divergence (000182)   | 1 billing_internal.reconcile_findings `divergence`, details.source `alert_drill` |
 *   | debit_without_gstin   | ops.alert_rule_debit_without_gstin (000192)  | local: a synthetic clinic `alert-drill synthetic clinic` trialing with a provider subscription due in 2 days; production: the same inside BEGIN ... ROLLBACK (no clinic is ever created in production) |
 *
 * Modes (exactly one):
 *   --local   runs the drill on THIS worktree's local stack only: `docker exec` into `supabase_db_<project_id>` from
 *             supabase/config.toml (loopback by construction; it never takes a URL, a host or a key). For the drill it
 *             pauses the `ops-evaluate-alerts` and `jobs-kick` pg_cron jobs if they are active (so nothing evaluates or
 *             sends in between) and restores them after; it deletes its own synthetic rows and the `alert.notify` jobs
 *             its alerts enqueued; the resolved alert rows stay as history.
 *   --print   prints the production drill for the PO (SQL editor steps, waits, expected e-mails). Connects to nothing.
 *   --json    (with --local) machine-readable result.
 * Exit: 0 = every alert fired and cleared (or --print), 1 = an alert did not, 2 = refused (bad arguments / no stack).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DRILL_KIND = "drill.alert_drill";
export const DRILL_CLINIC = "alert-drill synthetic clinic";
export const DRILL_SUBSCRIPTION = "sub_alertdrill000001";

/** One row per alert: rule name, the label of runbook section 1, and the plant / clear SQL. */
export const ALERTS = Object.freeze([
  {
    rule: "queue_lag",
    label: "queue_lag",
    plant: () =>
      `insert into ops.jobs (kind, payload, status, run_at, attempts, max_attempts, first_claimed_at, last_claimed_at, started_at, finished_at, dedupe_key)
select '${DRILL_KIND}', '{}'::jsonb, 'done', now() - interval '20 minutes', 1, 1, now() - interval '10 minutes', now() - interval '10 minutes',
       now() - interval '10 minutes', now() - interval '9 minutes', 'alert-drill:queue_lag:' || gen_random_uuid()
  from generate_series(1, 20);`,
    clear: () => `delete from ops.jobs where kind = '${DRILL_KIND}' and dedupe_key like 'alert-drill:queue_lag:%';`,
  },
  {
    rule: "dead_letter",
    label: "dead_letter",
    plant: () =>
      `insert into ops.jobs (kind, payload, status, run_at, attempts, max_attempts, finished_at, last_error, dedupe_key)
values ('${DRILL_KIND}', '{}'::jsonb, 'dead', now(), 1, 1, now(), 'alert_drill', 'alert-drill:dead_letter:' || gen_random_uuid());`,
    clear: () => `delete from ops.jobs where kind = '${DRILL_KIND}' and dedupe_key like 'alert-drill:dead_letter:%';`,
  },
  {
    rule: "backup_stale",
    label: "backup failure",
    plant: (env) =>
      `insert into ops.backup_runs (environment, started_at, finished_at, status, error_code)
values ('${env}', now(), now(), 'failed', 'alert_drill');`,
    clear: () => `delete from ops.backup_runs where status = 'failed' and error_code = 'alert_drill';`,
  },
  {
    rule: "billing_divergence",
    label: "billing divergence",
    plant: () => `insert into billing_internal.reconcile_findings (kind, details) values ('divergence', '{"source": "alert_drill"}'::jsonb);`,
    clear: () => `delete from billing_internal.reconcile_findings where kind = 'divergence' and details ->> 'source' = 'alert_drill';`,
  },
  {
    rule: "debit_without_gstin",
    label: "debit_without_gstin",
    plant: () =>
      `insert into public.tenants (name) values ('${DRILL_CLINIC}');
update public.tenant_subscriptions s
   set status = 'trialing', trial_start = now() - interval '1 day', trial_end = now() + interval '2 days',
       provider_subscription_id = '${DRILL_SUBSCRIPTION}'
  from public.tenants t
 where t.id = s.tenant_id and t.name = '${DRILL_CLINIC}';`,
    clear: () => `delete from public.tenants where name = '${DRILL_CLINIC}';`,
    productionRollbackOnly: true,
  },
]);

const RULE_RE = /^[a-z][a-z0-9_]{1,62}$/;

/** The rule's own check with its configured parameters: `t` when it fires now. */
export function firingSql(rule) {
  if (!RULE_RE.test(rule)) throw new Error("bad_rule");
  return `select f.firing from ops.alert_rules r, lateral ops.alert_rule_${rule}(r.params) f where r.rule = '${rule}';`;
}

// ---------------------------------------------------------------------------------------------------------------------
// --print: the production drill (PO). No connection.
// ---------------------------------------------------------------------------------------------------------------------

export function printPlan() {
  const out = [];
  out.push("# Production alert drill (PO; docs/runbooks/alerts.md section 3). Nothing here connects anywhere.");
  out.push("");
  out.push("Run each block in the production Supabase SQL editor (connected as postgres), one alert at a time, in this order.");
  out.push("pg_cron evaluates alerts every 5 minutes; the alert e-mail goes to OPS_ALERT_EMAIL with a subject ending");
  out.push("`<SEVERITY> <rule>` and a body of ids and counts only. Record fired/cleared times (IST) in the runbook's verify block.");
  out.push("Only rows this drill marks are written and deleted; no clinic data is read or changed.");
  for (const a of ALERTS) {
    out.push("");
    out.push(`## ${a.label} (rule \`${a.rule}\`)`);
    out.push("");
    out.push("1. Precondition (must print `f`; if `t`, the alert is already real: handle it first, do not drill):");
    out.push("");
    out.push("```sql");
    out.push(firingSql(a.rule));
    out.push("```");
    if (a.productionRollbackOnly) {
      out.push("");
      out.push("2. Check the rule inside a transaction that is ROLLED BACK (no clinic is created in production). Expected `t` while");
      out.push("   `platform_settings.supplier_gstin` is NULL (UAT); after the GSTIN is set (G7) expected `f`. The e-mail path is");
      out.push("   the same as for the alerts above, so this alert is verified by its rule only.");
      out.push("");
      out.push("```sql");
      out.push("begin;");
      out.push(a.plant("production"));
      out.push(firingSql(a.rule));
      out.push("rollback;");
      out.push("```");
      continue;
    }
    out.push("");
    out.push("2. Create the synthetic condition:");
    out.push("");
    out.push("```sql");
    out.push(a.plant("production"));
    out.push("```");
    out.push("");
    out.push("3. Within 5 minutes the alert opens and the e-mail arrives. Check:");
    out.push("");
    out.push("```sql");
    out.push(`select id, status, first_seen from ops.alerts where rule = '${a.rule}' order by first_seen desc limit 1;`);
    out.push("```");
    out.push("");
    out.push("4. Clear it (deletes only the drill's own rows):");
    out.push("");
    out.push("```sql");
    out.push(a.clear());
    out.push("```");
    out.push("");
    out.push("5. Within 10 minutes (two clean evaluations) the alert resolves:");
    out.push("");
    out.push("```sql");
    out.push(`select id, status, resolved_at from ops.alerts where rule = '${a.rule}' order by first_seen desc limit 1;`);
    out.push("```");
  }
  out.push("");
  out.push("Paste back only: alert | fired at (IST) | cleared at (IST), and whether each e-mail arrived (yes/no, minutes).");
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// --local: this worktree's stack only.
// ---------------------------------------------------------------------------------------------------------------------

/** `supabase_db_<project_id>` from supabase/config.toml; refuses anything that is not a plain local project id. */
export function localDbContainer(root = ROOT) {
  let toml;
  try {
    toml = fs.readFileSync(path.join(root, "supabase/config.toml"), "utf8");
  } catch {
    throw new Error("no_local_stack_config");
  }
  const id = /^project_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  if (!id || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(id)) throw new Error("no_local_stack_config");
  return `supabase_db_${id}`;
}

/** A psql runner against the local container: statements in one session, tuples only. */
export function localPsql(container) {
  return (sql) =>
    execFileSync("docker", ["exec", "-i", container, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"], {
      input: sql,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 60_000,
      killSignal: "SIGKILL",
    })
      .trim()
      .split("\n")
      .filter(Boolean);
}

const CRON_JOBS = ["ops-evaluate-alerts", "jobs-kick"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function openAlertId(psql, rule) {
  const [id] = psql(`select id from ops.alerts where rule = '${rule}' and status = 'open';`);
  return id && UUID_RE.test(id) ? id : null;
}

/** Runs the drill. `psql(sql) -> lines`. Returns one result per alert (no clinic data, ids of drill alerts only). */
export function runLocal(psql) {
  const [hasCron] = psql("select to_regclass('cron.job') is not null;");
  const paused = [];
  if (hasCron === "t") {
    for (const job of CRON_JOBS) {
      const [active] = psql(`select active from cron.job where jobname = '${job}';`);
      if (active === "t") {
        psql(`select cron.alter_job((select jobid from cron.job where jobname = '${job}'), active := false);`);
        paused.push(job);
      }
    }
  }
  const results = [];
  try {
    for (const a of ALERTS) {
      const r = { rule: a.rule, label: a.label, alertId: null, fired: false, cleared: false, problem: null };
      results.push(r);
      const [firingBefore] = psql(firingSql(a.rule));
      if (firingBefore !== "f") {
        r.problem = firingBefore === "t" ? "precondition_firing" : "rule_missing";
        continue;
      }
      // A stale open alert of this rule (from an earlier condition) resolves after two clean evaluations.
      for (let i = 0; i < 2 && openAlertId(psql, a.rule); i++) psql("select ops.evaluate_alerts();");
      if (openAlertId(psql, a.rule)) {
        r.problem = "stale_open_alert";
        continue;
      }
      try {
        psql(`begin;\n${a.plant("local")}\ncommit;`);
        psql("select ops.evaluate_alerts();");
        r.alertId = openAlertId(psql, a.rule);
        r.fired = r.alertId !== null;
      } finally {
        psql(`begin;\n${a.clear()}\ncommit;`);
      }
      if (!r.fired) {
        r.problem = "did_not_fire";
        continue;
      }
      psql("select ops.evaluate_alerts();");
      psql("select ops.evaluate_alerts();");
      const [status] = psql(`select status from ops.alerts where id = '${r.alertId}';`);
      r.cleared = status === "resolved";
      if (!r.cleared) r.problem = "did_not_clear";
      // Local only: nothing is sent for a drill alert (the runner is not kicked); its notification jobs are removed.
      psql(`delete from ops.jobs where kind = 'alert.notify' and payload ->> 'alert_id' = '${r.alertId}';`);
    }
  } finally {
    for (const job of paused) psql(`select cron.alter_job((select jobid from cron.job where jobname = '${job}'), active := true);`);
  }
  return results;
}

export function renderResults(results) {
  const out = ["alert | fired | cleared | problem"];
  for (const r of results) out.push(`${r.label} | ${r.fired ? "yes" : "no"} | ${r.cleared ? "yes" : "no"} | ${r.problem ?? "-"}`);
  const ok = results.length === ALERTS.length && results.every((r) => r.fired && r.cleared);
  out.push(ok ? "alert-drill --local: PASS (each alert fired once and cleared)" : "alert-drill --local: FAIL");
  return { ok, text: out.join("\n") };
}

export function parseArgs(argv) {
  const a = { local: false, print: false, json: false };
  for (const k of argv) {
    if (k === "--local") a.local = true;
    else if (k === "--print") a.print = true;
    else if (k === "--json") a.json = true;
    else throw new Error("unknown_argument");
  }
  if (a.local === a.print) throw new Error("choose_exactly_one_of_local_or_print");
  if (a.json && !a.local) throw new Error("json_needs_local");
  return a;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`alert-drill refused: ${e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "refused"}\n`);
    process.exit(2);
  }
  if (args.print) {
    process.stdout.write(printPlan() + "\n");
    process.exit(0);
  }
  let results;
  try {
    results = runLocal(localPsql(localDbContainer()));
  } catch (e) {
    const code = e instanceof Error && /^[a-z_]+$/.test(e.message) ? e.message : "local_stack_unavailable";
    process.stderr.write(`alert-drill refused: ${code}\n`);
    process.exit(2);
  }
  const { ok, text } = renderResults(results);
  process.stdout.write((args.json ? JSON.stringify({ ok, results }, null, 2) : text) + "\n");
  process.exit(ok ? 0 : 1);
}
