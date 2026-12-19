/**
 * Runner lanes (migration 000211; staging finding 2026-12-19): every registered job kind must be claimable by a pass that
 * pg_cron actually starts, under the production configuration.
 *
 * Before 000211 the only scheduled pass (`jobs-kick`, budget 25 s) never claimed billing.tick (bound 30 s),
 * billing.housekeeping, billing.reconcile, billing.notify, tenant.lifecycle or tenant.export (50 s): the runner claims
 * only kinds whose bound plus margins fits its budget, so those jobs stayed pending forever. Specs that drive those
 * handlers pass their own (bigger) budget, so nothing noticed.
 *
 * - The guard: the real route (`POST /api/jobs/run`), the real handler registry (drill off) and the real lane table are
 *   driven once per scheduled lane with exactly the body that lane's kick sends (`SCHEDULED_LANES`, which
 *   scheduler-migration-db.spec.ts checks against the database's cron commands); a fake system client records the kinds
 *   each pass asks `claim_jobs` for. Every registered kind must be asked for by some lane.
 * - Lanes are disjoint (a long job never delays a message send) and each lane's worst case fits the pg_net wait, the
 *   route's `maxDuration` and its lease.
 * - The lane is a closed set: an unknown lane is 400 before any database access.
 */
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { maxDuration, POST } from "@/app/api/jobs/run/route";
import { mintRunnerToken } from "@/lib/jobs/auth";
import { getJobHandlers } from "@/lib/jobs/internal/registry";
import {
  LANE_HEADROOM_MS,
  LONG_PASS_CONFIG,
  ROUTE_MAX_DURATION_S,
  RUN_LANES,
  RUN_PASS_CONFIG,
  SCHEDULED_LANES,
} from "@/lib/jobs/internal/run-config";
import { jobCostMs, kindsForLane } from "@/lib/jobs/internal/runner";

const state = vi.hoisted(() => ({ calls: [] as Array<{ fn: string; kinds?: string[] }> }));

/** A system client that records the runner's RPCs and hands out no job. */
vi.mock("@/lib/supabase/system", () => ({
  getSystemDb: () => ({
    rpc: (fn: string, args: Record<string, unknown>) => {
      state.calls.push({ fn, kinds: fn === "claim_jobs" ? [...(args.p_kinds as string[])] : undefined });
      const data = fn === "jobs_runner_begin" ? 1 : fn === "claim_jobs" ? [] : null;
      return Promise.resolve({ data, error: null });
    },
  }),
}));

const secret = randomBytes(32).toString("hex");

async function post(body: string): Promise<Response> {
  return POST(
    new NextRequest("http://localhost/api/jobs/run", {
      method: "POST",
      headers: { authorization: `Bearer ${mintRunnerToken(secret)}`, "content-type": "application/json" },
      body,
    }),
  );
}

/** The kinds one pass of the route asked `claim_jobs` for. */
function claimedKinds(): string[] {
  return state.calls.filter((c) => c.fn === "claim_jobs").flatMap((c) => c.kinds ?? []);
}

beforeEach(() => {
  state.calls = [];
  vi.stubEnv("JOBS_RUNNER_SECRET", secret);
  vi.stubEnv("JOBS_DRILL_ENABLED", "false");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runner lanes: every registered kind is claimable by a scheduled pass", () => {
  it("each scheduled lane's kick body, through the real route, claims; together they claim every registered kind", async () => {
    const registered = Object.keys(getJobHandlers());
    expect(registered.some((k) => k.startsWith("drill."))).toBe(false);
    const byLane = new Map<string, string[]>();
    for (const lane of SCHEDULED_LANES) {
      state.calls = [];
      const res = await post(JSON.stringify(lane.body));
      byLane.set(`${lane.schedule} (${res.status})`, claimedKinds());
    }
    const claimed = new Set([...byLane.values()].flat());
    const unclaimable = registered
      .filter((k) => !claimed.has(k))
      .map((k) => `${k} (start cost ${jobCostMs(getJobHandlers()[k])} ms)`);
    expect(unclaimable, `claimed per scheduled pass: ${JSON.stringify(Object.fromEntries(byLane))}`).toEqual([]);
  });

  it("every scheduled lane answers 200 and records one runner run", async () => {
    for (const lane of SCHEDULED_LANES) {
      state.calls = [];
      const res = await post(JSON.stringify(lane.body));
      expect(res.status, lane.schedule).toBe(200);
      expect(await res.json(), lane.schedule).toMatchObject({ ok: true, claimed: 0 });
      expect(state.calls.map((c) => c.fn), lane.schedule).toEqual(["jobs_runner_begin", "claim_jobs", "jobs_runner_end"]);
    }
  });

  it("the standard pass never claims a long kind (a 50 s job cannot delay a message send) and claims the short ones", async () => {
    const handlers = getJobHandlers();
    const res = await post(JSON.stringify({ source: "pg_cron" }));
    expect(res.status).toBe(200);
    const standard = claimedKinds();
    expect(standard.sort()).toEqual(kindsForLane(handlers, "standard").sort());
    for (const kind of ["message.send", "webhook.deliver", "alert.notify", "reminder.scan"]) expect(standard).toContain(kind);
    for (const kind of ["billing.tick", "billing.housekeeping", "billing.reconcile", "billing.notify", "tenant.lifecycle", "tenant.export"]) {
      expect(standard).not.toContain(kind);
    }
  });

  it("the long pass claims exactly the kinds that do not fit the standard budget, each within its own budget", async () => {
    const handlers = getJobHandlers();
    const res = await post(JSON.stringify({ source: "pg_cron", lane: "long" }));
    expect(res.status).toBe(200);
    const long = claimedKinds();
    expect(long.sort()).toEqual(kindsForLane(handlers, "long").sort());
    expect(long).toEqual(
      expect.arrayContaining(["billing.tick", "billing.housekeeping", "billing.reconcile", "billing.notify", "tenant.lifecycle", "tenant.export"]),
    );
    for (const kind of long) {
      expect(jobCostMs(handlers[kind]), kind).toBeGreaterThan(RUN_PASS_CONFIG.budgetMs - LANE_HEADROOM_MS);
      // Headroom: the first claim happens after the begin RPC, so a kind costing the whole budget would never fit.
      expect(jobCostMs(handlers[kind]), kind).toBeLessThanOrEqual(LONG_PASS_CONFIG.budgetMs - LANE_HEADROOM_MS);
    }
  });

  it("lanes are disjoint and together cover the registry", () => {
    const handlers = getJobHandlers();
    const standard = kindsForLane(handlers, "standard");
    const long = kindsForLane(handlers, "long");
    expect(standard.filter((k) => long.includes(k))).toEqual([]);
    expect([...standard, ...long].sort()).toEqual(Object.keys(handlers).sort());
    for (const kind of standard) {
      expect(jobCostMs(handlers[kind]), kind).toBeLessThanOrEqual(RUN_PASS_CONFIG.budgetMs - LANE_HEADROOM_MS);
    }
  });
});

describe("runner lanes: time bounds", () => {
  it("the route's maxDuration is ROUTE_MAX_DURATION_S", () => {
    expect(maxDuration).toBe(ROUTE_MAX_DURATION_S);
  });

  it.each(SCHEDULED_LANES.map((l) => [l.lane, l] as const))(
    "%s: the budget ends before pg_net stops waiting; the worst case (every RPC stalled) fits maxDuration and the lease",
    (_name, lane) => {
      const config = RUN_LANES[lane.lane];
      // begin + (start + finish of the last job) + parallel release + end: five RPC bounds after the budget.
      const worstMs = config.budgetMs + 5 * config.rpcTimeoutMs;
      expect(config.budgetMs).toBeLessThan(lane.kickTimeoutMs);
      expect(lane.kickTimeoutMs).toBeLessThanOrEqual(ROUTE_MAX_DURATION_S * 1000);
      expect(worstMs).toBeLessThanOrEqual(ROUTE_MAX_DURATION_S * 1000);
      expect(config.leaseSeconds * 1000).toBeGreaterThan(worstMs);
    },
  );
});

describe("runner lanes: the body", () => {
  it.each([
    ['{"source":"pg_cron","lane":"bulk"}', "an unknown lane"],
    ['{"source":"pg_cron","lane":""}', "an empty lane"],
    ['{"source":"pg_cron","lane":["long"]}', "a lane array"],
  ])("refuses %s (%s) with 400 before any database access", async (body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('{"ok":false}');
    expect(state.calls).toEqual([]);
  });

  it("an explicit standard lane is the standard pass", async () => {
    const res = await post(JSON.stringify({ source: "manual", lane: "standard" }));
    expect(res.status).toBe(200);
    expect(claimedKinds().sort()).toEqual(kindsForLane(getJobHandlers(), "standard").sort());
  });
});
