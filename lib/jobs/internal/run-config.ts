/**
 * The production runner pass configuration (V2-04 04-02, revised 04-07b for M-FAIR and review A L-3; two lanes since
 * migration 000211). `/api/jobs/run` passes exactly these values to `runJobs`, and the fairness and budget specs drive
 * the real runner with them.
 *
 * Two lanes, each kicked every minute by its own pg_cron schedule (`ops.kick_job_runner(lane)`):
 *
 * - **standard** (`jobs-kick`, {@link RUN_PASS_CONFIG}): every kind whose bound fits the 25 s budget (messages,
 *   webhooks, alerts, reminders, sweeps). Unchanged since 04-07b.
 * - **long** (`jobs-kick-long`, {@link LONG_PASS_CONFIG}): the kinds whose bound does not fit 25 s (the billing and
 *   tenant lifecycle jobs and the tenant export, bounds 30-50 s). Before 000211 these kinds were registered but no pass
 *   could ever start them (the runner claims only kinds whose bound fits its budget), so they stayed pending forever
 *   (staging, 2026-12-08 to 12-19). A kind belongs to exactly one lane ({@link laneOfCost}), so a long job never delays
 *   a message send.
 *
 * Standard lane:
 * - `budgetMs` 25 s: the window in which the pass starts work (pg_net waits 30 s for the response). A job starts only if
 *   its handler bound plus margins still fits (runner `jobCostMs`), so a 12 s message send starts with ≥ 13.5 s left.
 * - `batch` 10 / `perTenant` 5: each claim takes up to 10 due jobs, round-robin across the least recently served
 *   tenants (04-07d, N-1: migration 000044 rotates through every tenant with due work, so a clinic is served within
 *   ceil(tenants with due work / 10) claims) and at most 5 from one tenant, so one clinic's backlog never fills a batch
 *   while another clinic has due work.
 *   Jobs of a batch that no longer fit the budget are handed back unstarted (no attempt spent, and, 04-07e N-1b,
 *   migration 000045, no turn spent: the tenant stays at the front of the rotation); a batch starts least recently
 *   served tenant first.
 * - `leaseSeconds` 120: far above the budget, so a live pass never loses a lease, and the time an abandoned handler
 *   (one that ignored its abort) keeps its job away from other runners.
 * - `rpcTimeoutMs` 4 s: hard bound per queue RPC. Worst case for one pass:
 *   begin T + budget + (start T + finish T of the last job) + parallel release T + end T = 25 + 5 × 4 = 45 s.
 *
 * Long lane: budget 90 s (a 50 s job starts while ≥ 51.5 s are left, so a pass starts long jobs during its first
 * 38.5 s), batch 5, at most 2 per tenant; worst case 90 + 5 × 4 = 110 s; pg_net waits 120 s for it; lease 180 s.
 *
 * Both lanes end within the route's `maxDuration` ({@link ROUTE_MAX_DURATION_S}, 120 s) even when every RPC stalls to
 * its bound (tests/jobs/run-lanes.spec.ts checks these inequalities).
 */

/** The two runner lanes; the route reads it from the kick's JSON body (`lane`, absent = standard). */
export type RunLane = "standard" | "long";

export interface RunPassConfig {
  budgetMs: number;
  batch: number;
  leaseSeconds: number;
  perTenant: number;
  rpcTimeoutMs: number;
}

/** The standard lane (`jobs-kick`). */
export const RUN_PASS_CONFIG = {
  budgetMs: 25_000,
  batch: 10,
  leaseSeconds: 120,
  perTenant: 5,
  rpcTimeoutMs: 4_000,
} as const satisfies RunPassConfig;

/** The long lane (`jobs-kick-long`, migration 000211). */
export const LONG_PASS_CONFIG = {
  budgetMs: 90_000,
  batch: 5,
  leaseSeconds: 180,
  perTenant: 2,
  rpcTimeoutMs: 4_000,
} as const satisfies RunPassConfig;

export const RUN_LANES: Readonly<Record<RunLane, RunPassConfig>> = {
  standard: RUN_PASS_CONFIG,
  long: LONG_PASS_CONFIG,
};

/**
 * What pg_cron sends per lane (migration 000211, `ops.kick_job_runner(lane)`): the schedule, the JSON body and how long
 * pg_net waits for the answer. tests/jobs/scheduler-migration-db.spec.ts checks the database against this table.
 */
export const SCHEDULED_LANES = [
  { lane: "standard", schedule: "jobs-kick", body: { source: "pg_cron" }, kickTimeoutMs: 30_000 },
  { lane: "long", schedule: "jobs-kick-long", body: { source: "pg_cron", lane: "long" }, kickTimeoutMs: 120_000 },
] as const satisfies ReadonlyArray<{
  lane: RunLane;
  schedule: string;
  body: Record<string, string>;
  kickTimeoutMs: number;
}>;

/**
 * Budget a kind must leave free in its lane: the pass's first claim happens after the begin RPC, so a kind costing the
 * whole budget would never fit the time left (review finding, 000211). tests/jobs/run-lanes.spec.ts requires every
 * kind's cost to be at most its lane's budget minus this.
 */
export const LANE_HEADROOM_MS = 1_000;

/** The lane of a kind whose start cost (runner `jobCostMs`) is `costMs`: standard when it fits that lane's budget. */
export function laneOfCost(costMs: number): RunLane {
  return costMs <= RUN_PASS_CONFIG.budgetMs - LANE_HEADROOM_MS ? "standard" : "long";
}

/**
 * The route's hard limit (`maxDuration` in app/api/jobs/run/route.ts). Needs Vercel Fluid compute (up to 300 s on every
 * plan); without it Hobby caps functions at 60 s and the long lane would be cut off mid-job.
 */
export const ROUTE_MAX_DURATION_S = 120;
