/**
 * Migration 000211 (staging finding 2026-12-19): superseded periodic jobs. While no pass could claim the long system jobs,
 * pg_cron kept enqueuing one per slot (about 1 400 pending on staging). The five tenant-less periodic kinds act on the
 * clock at run time (empty payload, p_now = now()), so a newer job of the kind does all an older pending one would:
 *
 * - `ops.enqueue_billing_job` / `ops.enqueue_billing_housekeeping` cancel (`cancelled`, `last_error` `superseded`,
 *   `finished_at` set; never deleted) the pending jobs of their kind created before the job they return. A running job,
 *   a newer job, another kind and the kept job are untouched.
 * - `ops.supersede_periodic_backlog()` (run once by the migration) keeps the newest pending or running job of each
 *   periodic kind and supersedes the older pending ones; it returns the counts per kind.
 * - `ops.supersede_periodic_jobs` refuses any other kind (22023), and returns 0 for a keep id that is not a pending,
 *   running or done job of that kind.
 * - No API role executes any of them; none is SECURITY DEFINER.
 *
 * Every case runs in one psql session inside `begin … rollback` (synthetic jobs only, nothing committed).
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { psql, psqlSession } from "../helpers/sql";

const PERIODIC = ["billing.housekeeping", "billing.notify", "billing.reconcile", "billing.tick", "tenant.lifecycle"] as const;

/**
 * Removes (inside the case's rolled-back transaction) every tenant-less job of the periodic kinds, so a case sees only
 * its own rows whatever a long-lived stack holds (a real slot's job that is dead, a running manual lifecycle job).
 */
const ISOLATE = `delete from ops.jobs where tenant_id is null and kind in (${PERIODIC.map((k) => `'${k}'`).join(", ")})`;

/** A dedupe-key prefix unique to one case (hex: SQL-safe by construction). */
const prefix = () => `spec-supersede-${randomBytes(6).toString("hex")}`;

/** Statements that add a tenant-less pending job of `kind` with key `<p>:<name>`, created `ageSql` ago (negative = later). */
function job(p: string, kind: string, name: string, ageSql: string, status: "pending" | "running" = "pending"): string[] {
  const key = `${p}:${name}`;
  const out = [
    `select ops.enqueue_job('${kind}', NULL, '{}'::jsonb, '${key}', now() - interval '${ageSql}', 3) is not null`,
    `update ops.jobs set created_at = now() - interval '${ageSql}' where dedupe_key = '${key}'`,
  ];
  if (status === "running") {
    out.push(
      `update ops.jobs set status = 'running', lease_token = gen_random_uuid(), locked_until = now() + interval '2 minutes', ` +
        `locked_by = 'spec', attempts = 1 where dedupe_key = '${key}'`,
    );
  }
  return out;
}

/** `name|status|last_error|finished` for every job of the case, by key. */
function rowsOf(p: string): string {
  return (
    `select 'J|' || substr(dedupe_key, ${p.length + 2}) || '|' || status || '|' || coalesce(last_error, '-') || '|' || ` +
    `(finished_at is not null) from ops.jobs where dedupe_key like '${p}:%' order by dedupe_key`
  );
}

function jobs(lines: string[]): Record<string, string> {
  return Object.fromEntries(
    lines.filter((l) => l.startsWith("J|")).map((l) => {
      const [, name, ...rest] = l.split("|");
      return [name, rest.join("|")];
    }),
  );
}

describe("000211: enqueueing a periodic job supersedes the older pending ones of its kind", () => {
  it("billing.tick: older pending → cancelled 'superseded'; running, newer, other-kind and the kept job untouched", () => {
    const p = prefix();
    const lines = psqlSession([
      "begin",
      ISOLATE,
      ...job(p, "billing.tick", "old1", "3 hours"),
      ...job(p, "billing.tick", "old2", "2 hours"),
      ...job(p, "billing.tick", "running", "4 hours", "running"),
      ...job(p, "billing.tick", "newer", "-1 hour"),
      ...job(p, "billing.notify", "other-kind", "5 hours"),
      "select set_config('spec.keep', ops.enqueue_billing_job('billing.tick', interval '15 minutes')::text, true) is not null",
      "select 'K|' || status || '|' || kind || '|' || coalesce(last_error, '-') from ops.jobs where id = current_setting('spec.keep')::uuid",
      rowsOf(p),
      "rollback",
    ]);
    const keep = lines.find((l) => l.startsWith("K|"));
    expect(keep).toMatch(/^K\|(pending|running|done)\|billing\.tick\|/);
    expect(jobs(lines)).toEqual({
      newer: "pending|-|false",
      old1: "cancelled|superseded|true",
      old2: "cancelled|superseded|true",
      "other-kind": "pending|-|false",
      running: "running|-|false",
    });
  });

  it.each([
    ["billing.notify", "select ops.enqueue_billing_job('billing.notify', interval '1 day')"],
    ["billing.reconcile", "select ops.enqueue_billing_job('billing.reconcile', interval '1 day')"],
    ["tenant.lifecycle", "select ops.enqueue_billing_job('tenant.lifecycle', interval '1 day')"],
    ["billing.housekeeping", "select ops.enqueue_billing_housekeeping()"],
  ])("%s: the schedule's own enqueue supersedes 11 days of pending slots", (kind, enqueue) => {
    const p = prefix();
    const days = Array.from({ length: 11 }, (_, i) => i + 1);
    const lines = psqlSession([
      "begin",
      ISOLATE,
      ...days.flatMap((d) => job(p, kind, `d${String(d).padStart(2, "0")}`, `${d} days`)),
      `${enqueue} is not null`,
      rowsOf(p),
      "rollback",
    ]);
    const rows = jobs(lines);
    expect(Object.keys(rows)).toHaveLength(11);
    expect(new Set(Object.values(rows))).toEqual(new Set(["cancelled|superseded|true"]));
  });

  it("a repeated enqueue in the same slot returns the same job and supersedes nothing more", () => {
    const lines = psqlSession([
      "begin",
      ISOLATE,
      "select 'A|' || ops.enqueue_billing_job('billing.tick', interval '15 minutes')",
      "select 'B|' || ops.enqueue_billing_job('billing.tick', interval '15 minutes')",
      "select 'S|' || ops.supersede_periodic_jobs('billing.tick', (select id from ops.jobs where dedupe_key like 'billing.tick:%' order by created_at desc limit 1))",
      "rollback",
    ]);
    const a = lines.find((l) => l.startsWith("A|"))!.slice(2);
    expect(lines.find((l) => l.startsWith("B|"))!.slice(2)).toBe(a);
    expect(lines).toContain("S|0");
  });
});

describe("000211: ops.supersede_periodic_backlog() (the migration's one-off, kept for later outages)", () => {
  it("keeps the newest pending job of every periodic kind and supersedes the older pending ones", () => {
    const p = prefix();
    const setup = PERIODIC.flatMap((kind) => [
      ...job(p, kind, `${kind}-1-oldest`, "10 days"),
      ...job(p, kind, `${kind}-2-older`, "5 days"),
      // Newer than anything else of the kind in the database, so it is the one kept.
      ...job(p, kind, `${kind}-3-newest`, "-1 hour"),
    ]);
    const lines = psqlSession(["begin", ISOLATE, ...setup, "select 'R|' || ops.supersede_periodic_backlog()::text", rowsOf(p), "rollback"]);
    const result = JSON.parse(lines.find((l) => l.startsWith("R|"))!.slice(2)) as Record<string, number>;
    expect(Object.keys(result).sort()).toEqual([...PERIODIC]);
    for (const kind of PERIODIC) expect(result[kind], kind).toBe(2);
    const rows = jobs(lines);
    for (const kind of PERIODIC) {
      expect(rows[`${kind}-1-oldest`], kind).toBe("cancelled|superseded|true");
      expect(rows[`${kind}-2-older`], kind).toBe("cancelled|superseded|true");
      expect(rows[`${kind}-3-newest`], kind).toBe("pending|-|false");
    }
  });

  it("leaves a running newest job running and still supersedes the older pending ones; tenant jobs and other kinds untouched", () => {
    const p = prefix();
    const lines = psqlSession([
      "begin",
      ISOLATE,
      ...job(p, "billing.tick", "old", "2 days"),
      ...job(p, "billing.tick", "live", "-1 hour", "running"),
      ...job(p, "audit.seal", "other", "3 days"),
      "select 'R|' || ops.supersede_periodic_backlog()::text",
      rowsOf(p),
      "rollback",
    ]);
    expect(jobs(lines)).toEqual({
      live: "running|-|false",
      old: "cancelled|superseded|true",
      other: "pending|-|false",
    });
  });

  it("never keeps a running job the reaper will dead-letter (expired lease, no attempts left): the newest pending is kept", () => {
    const p = prefix();
    const lines = psqlSession([
      "begin",
      ISOLATE,
      ...job(p, "billing.notify", "old", "3 days"),
      ...job(p, "billing.notify", "pending-newest", "1 day"),
      ...job(p, "billing.notify", "exhausted", "-1 hour", "running"),
      `update ops.jobs set locked_until = now() - interval '1 minute', attempts = max_attempts where dedupe_key = '${p}:exhausted'`,
      "select 'R|' || ops.supersede_periodic_backlog()::text",
      rowsOf(p),
      "rollback",
    ]);
    expect(jobs(lines)).toEqual({
      exhausted: "running|-|false",
      old: "cancelled|superseded|true",
      "pending-newest": "pending|-|false",
    });
  });

  it("nothing pending: supersedes nothing", () => {
    const lines = psqlSession([
      "begin",
      ISOLATE,
      "select 'R|' || ops.supersede_periodic_backlog()::text",
      "rollback",
    ]);
    expect(lines).toContain("R|{}");
  });
});

describe("000211: ops.supersede_periodic_jobs guards and grants", () => {
  it.each([["message.send"], ["tenant.export"], ["billing.refund"], ["drill.noop"]])("refuses the non-periodic kind %s (22023)", (kind) => {
    expect(() => psql(`select ops.supersede_periodic_jobs('${kind}', gen_random_uuid())`)).toThrow(/periodic_kind_refused/);
  });

  it("returns 0 for a keep id that is not a live job of the kind", () => {
    const p = prefix();
    const lines = psqlSession([
      "begin",
      ISOLATE,
      ...job(p, "billing.tick", "old", "1 day"),
      ...job(p, "billing.notify", "notify", "-1 hour"),
      "select 'U|' || ops.supersede_periodic_jobs('billing.tick', gen_random_uuid())",
      // A job of another kind is not a keep for billing.tick.
      `select 'O|' || ops.supersede_periodic_jobs('billing.tick', (select id from ops.jobs where dedupe_key = '${p}:notify'))`,
      rowsOf(p),
      "rollback",
    ]);
    expect(lines).toContain("U|0");
    expect(lines).toContain("O|0");
    expect(jobs(lines).old).toBe("pending|-|false");
  });

  it("no API role executes the new or changed functions; none is SECURITY DEFINER", () => {
    const fns = [
      "ops.supersede_periodic_jobs(text, uuid)",
      "ops.supersede_periodic_backlog()",
      "ops.enqueue_billing_job(text, interval)",
      "ops.enqueue_billing_housekeeping()",
      "ops.ensure_schedules(boolean)",
    ];
    for (const fn of fns) {
      for (const role of ["anon", "authenticated", "service_role"]) {
        expect(psql(`select has_function_privilege('${role}', '${fn}', 'execute')`), `${role} ${fn}`).toEqual(["f"]);
      }
      expect(psql(`select count(*) from aclexplode((select proacl from pg_proc where oid = '${fn}'::regprocedure)) a where a.grantee = 0`), fn).toEqual(["0"]);
      expect(psql(`select prosecdef from pg_proc where oid = '${fn}'::regprocedure`), fn).toEqual(["f"]);
    }
  });
});
