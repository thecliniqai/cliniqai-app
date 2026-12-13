/**
 * V2-15 15-03: `scripts/ops/alert-drill.mjs` against the local stack (roadmap 17.1 "queue-lag and dead-letter alerts
 * tested by a drill"; docs/runbooks/alerts.md).
 *
 * `--local` (run as the PO and CI run it, a child process) fires each of the five alerts (queue_lag, dead_letter, backup
 * failure = backup_stale, billing_divergence, debit_without_gstin) once through `ops.evaluate_alerts()` and clears it.
 * Proven from the database, not from the script's word: each reported alert id is an `ops.alerts` row of its rule that
 * is now `resolved` with `first_seen <= resolved_at`; every synthetic row the drill planted is gone; no `alert.notify`
 * job of a drill alert is left; the pg_cron jobs the drill pauses are as they were before. A rule that cannot fire (its
 * condition is removed by a scratch rule body) is reported as `did_not_fire` and the run fails (exit 1).
 * `--print` connects to nothing (it runs with no `docker` on PATH) and covers all five rules; argument mistakes refuse
 * with exit 2.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ALERTS, DRILL_CLINIC, DRILL_KIND, firingSql, printPlan } from "@/scripts/ops/alert-drill.mjs";
import { psql, psqlSession } from "../helpers/sql";
import { resetAlertState } from "../jobs/alert-helpers";
import { ROOT } from "../ci/run-checker";

const SCRIPT = path.join(ROOT, "scripts/ops/alert-drill.mjs");
const RULES = ["queue_lag", "dead_letter", "backup_stale", "billing_divergence", "debit_without_gstin"];

interface DrillResult {
  rule: string;
  alertId: string | null;
  fired: boolean;
  cleared: boolean;
  problem: string | null;
}

function drill(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", env, timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function syntheticRows(): string[] {
  return psql(
    `select (select count(*) from ops.jobs where kind = '${DRILL_KIND}') || '|' || ` +
      `(select count(*) from ops.backup_runs where error_code = 'alert_drill') || '|' || ` +
      `(select count(*) from billing_internal.reconcile_findings where details ->> 'source' = 'alert_drill') || '|' || ` +
      `(select count(*) from public.tenants where name = '${DRILL_CLINIC}')`,
  );
}

const cronStates = () => psql("select jobname || '=' || active from cron.job where jobname in ('ops-evaluate-alerts', 'jobs-kick') order by jobname");

/**
 * Each drilled rule must be quiet before the drill plants its own row, but earlier DB files in the same lane (DB files run one
 * at a time; the order differs between local runs and CI shards) legitimately leave rows that make a rule fire, which the
 * drill reports as `precondition_firing` (seen in the V2-15 evidence runs). This throwaway test database therefore moves
 * those earlier rows out of each rule's window before the drill, with triggers off so `updated_at` keeps the moved value:
 *   queue_lag: jobs first claimed in the last 30 minutes (run_at and first_claimed_at both an hour back);
 *   dead_letter: dead jobs, dead-lettered messages and failed webhook deliveries of the last 30 minutes;
 *   backup_stale: earlier ops.backup_runs rows (backup specs record failed runs on purpose);
 *   billing_divergence: divergence findings of the last 25 hours (two days back);
 *   debit_without_gstin: earlier clinics' provider subscriptions due within the window (cancel_at_period_end set).
 * Nothing here touches the drill's own rows, and no later file depends on these earlier rows.
 */
function quietEarlierState(): void {
  psql(
    "set session_replication_role = replica; " +
      `update ops.jobs set run_at = run_at - interval '1 hour', first_claimed_at = first_claimed_at - interval '1 hour' where first_claimed_at >= now() - interval '30 minutes' and kind <> '${DRILL_KIND}'; ` +
      "update ops.jobs set finished_at = finished_at - interval '1 hour' where status = 'dead' and finished_at >= now() - interval '30 minutes'; " +
      "update public.communication_queue set updated_at = updated_at - interval '1 hour' where status = 'dead_letter' and updated_at >= now() - interval '30 minutes'; " +
      "update public.webhook_delivery_queue set updated_at = updated_at - interval '1 hour' where status = 'failed' and updated_at >= now() - interval '30 minutes'; " +
      "delete from ops.backup_runs where error_code is distinct from 'alert_drill'; " +
      "update billing_internal.reconcile_findings set found_at = found_at - interval '2 days' where kind = 'divergence' and found_at > now() - interval '25 hours'; " +
      "update public.tenant_subscriptions s set cancel_at_period_end = true from public.tenants t " +
      `where t.id = s.tenant_id and t.name <> '${DRILL_CLINIC}' and s.provider_subscription_id is not null and not s.cancel_at_period_end; ` +
      "set session_replication_role = origin;",
  );
}

// debit_without_gstin fires only while the platform has no supplier GSTIN; earlier billing files may leave one set. This
// file clears it for its own run and puts back what it found (DB files run one at a time).
let gstinBefore: string | null = null;

beforeAll(() => {
  resetAlertState();
  quietEarlierState();
  gstinBefore = psql("select coalesce(supplier_gstin, '') from public.platform_settings where id")[0] || null;
  psql("update public.platform_settings set supplier_gstin = null where id");
});

afterAll(() => {
  if (gstinBefore && /^[0-9]{2}[A-Z0-9]{13}$/.test(gstinBefore)) {
    psql(`update public.platform_settings set supplier_gstin = '${gstinBefore}' where id`);
  }
  resetAlertState();
});

describe("alert-drill --local (15-03)", () => {
  it("fires each of the five alerts once and clears it, leaving no synthetic row and no notification job", () => {
    const cronBefore = cronStates();
    const r = drill(["--local", "--json"]);
    expect(r.stderr).toBe("");
    expect(r.status, r.stdout).toBe(0);
    const out = JSON.parse(r.stdout) as { ok: boolean; results: DrillResult[] };
    expect(out.ok).toBe(true);
    expect(out.results.map((x) => x.rule)).toEqual(RULES);

    for (const result of out.results) {
      expect(result, result.rule).toMatchObject({ fired: true, cleared: true, problem: null });
      const [row] = psql(
        `select rule || '|' || status || '|' || (resolved_at is not null and first_seen <= resolved_at) from ops.alerts where id = '${result.alertId}'`,
      );
      expect(row).toBe(`${result.rule}|resolved|true`);
      expect(psql(`select count(*) from ops.jobs where kind = 'alert.notify' and payload ->> 'alert_id' = '${result.alertId}'`)).toEqual(["0"]);
    }
    expect(syntheticRows()).toEqual(["0|0|0|0"]);
    for (const rule of RULES) expect(psql(firingSql(rule)), rule).toEqual(["f"]);
    expect(cronStates()).toEqual(cronBefore);
  });

  it("reports an alert that cannot fire as did_not_fire and fails (exit 1)", () => {
    resetAlertState();
    // Scratch: the billing_divergence rule never fires for this run (its parameter window is 0 hours), restored after.
    const [params] = psql("select params::text from ops.alert_rules where rule = 'billing_divergence'");
    psql(`update ops.alert_rules set params = '{"window_hours": 0}'::jsonb where rule = 'billing_divergence'`);
    try {
      const r = drill(["--local", "--json"]);
      expect(r.status).toBe(1);
      const out = JSON.parse(r.stdout) as { ok: boolean; results: DrillResult[] };
      expect(out.ok).toBe(false);
      expect(out.results.find((x) => x.rule === "billing_divergence")).toMatchObject({ fired: false, problem: "did_not_fire" });
      expect(out.results.filter((x) => x.rule !== "billing_divergence").every((x) => x.fired && x.cleared)).toBe(true);
    } finally {
      psqlSession([`update ops.alert_rules set params = '${params.replace(/'/g, "''")}'::jsonb where rule = 'billing_divergence'`]);
    }
    expect(syntheticRows()).toEqual(["0|0|0|0"]);
  });
});

describe("alert-drill --print and argument refusals", () => {
  it("--print connects to nothing (no docker on PATH) and gives every rule's precondition, plant, check and clear", () => {
    const r = drill(["--print"], { PATH: "/nonexistent" } as unknown as NodeJS.ProcessEnv);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(printPlan() + "\n");
    for (const a of ALERTS) {
      expect(r.stdout).toContain(firingSql(a.rule));
      expect(r.stdout).toContain(a.plant("production"));
    }
    // debit_without_gstin is checked inside a rolled-back transaction in production: no clinic is created there.
    const gstin = r.stdout.slice(r.stdout.indexOf("## debit_without_gstin"));
    expect(gstin).toMatch(/begin;[\s\S]*insert into public\.tenants[\s\S]*rollback;/);
    expect(gstin).not.toContain("commit");
  });

  it.each([[[]], [["--local", "--print"]], [["--json"]], [["--print", "--json"]], [["--host", "db.example.test"]]])(
    "refuses %j with exit 2 and a fixed code",
    (args) => {
      const r = drill(args as string[], { PATH: "/nonexistent" } as unknown as NodeJS.ProcessEnv);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/^alert-drill refused: [a-z_]+\n$/);
      expect(r.stdout).toBe("");
    },
  );
});
