/**
 * Migration 000207 (cancel-queue done marker), on the local stack:
 * - the service role's `billing_cancel_queue_system('done')` writes done_at (it failed with 42501 before: the RPC is SECURITY INVOKER
 *   and service_role holds only SELECT on billing_internal.subscriptions_to_cancel); 'failed' adds one attempt;
 * - billing.housekeeping cancels a queued subscription at the provider once, marks it done, and the next run neither lists nor
 *   cancels it again (before the fix it was cancelled on every run, forever);
 * - anon and authenticated still cannot call the RPC or the definer helper, nor read or write the queue table; the service role
 *   still cannot write the table directly (only through the helper's two writes).
 * Synthetic provider ids only.
 */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { BillingProviderError, type BillingProvider, type ProviderSubscription } from "@/lib/billing/provider";
import { createBillingHousekeepingHandler } from "@/lib/jobs/internal/handlers/billing-housekeeping";
import type { ClaimedJob, JobContext } from "@/lib/jobs/internal/types";
import { log } from "@/lib/log";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql } from "../helpers/sql";

const RUN = randomUUID().replace(/-/g, "").slice(0, 12);
const subId = (n: string) => `sub_cq${RUN}${n}`;
const created: string[] = [];

function queue(id: string): void {
  created.push(id);
  // queued_at far in the past: 'list' returns the 200 oldest pending rows, so leftovers on a long-lived stack never hide this one.
  psql(
    `insert into billing_internal.subscriptions_to_cancel (provider_subscription_id, at_cycle_end, reason, queued_at) values ('${id}', false, 'superseded_checkout', '2000-01-01T00:00:00Z')`,
  );
}
function row(id: string): { done: boolean; attempts: number } {
  const [line] = psql(`select (done_at is not null)::text || '|' || attempts from billing_internal.subscriptions_to_cancel where provider_subscription_id = '${id}'`);
  const [done, attempts] = (line ?? "").split("|");
  return { done: done === "true", attempts: Number(attempts) };
}
/** Runs `sql` as `role` (with an end-user JWT for authenticated) and returns the error text, or null when it succeeded. */
function asRole(role: "anon" | "authenticated" | "service_role", sql: string): string | null {
  const claims =
    role === "authenticated" ? `select set_config('request.jwt.claims', '{"sub":"${randomUUID()}","role":"authenticated"}', true); ` : "";
  try {
    psql(`begin; ${claims}set local role ${role}; ${sql}; rollback;`);
    return null;
  } catch (err) {
    return String((err as Error).message);
  }
}

afterAll(() => {
  if (created.length > 0) {
    psql(`delete from billing_internal.subscriptions_to_cancel where provider_subscription_id in (${created.map((id) => `'${id}'`).join(",")})`);
  }
});

describe("billing_cancel_queue_system done / failed (000207)", () => {
  it("the service role marks a queued cancel done (done_at written, no 42501); a second 'done' finds nothing", async () => {
    const id = subId("a");
    queue(id);
    const db = getAdminClient();
    const first = await db.rpc("billing_cancel_queue_system", { p_action: "done", p_sub: id, p_now: new Date().toISOString() });
    expect(first.error).toBeNull();
    expect(first.data).toBe(true);
    expect(row(id).done).toBe(true);
    const again = await db.rpc("billing_cancel_queue_system", { p_action: "done", p_sub: id, p_now: new Date().toISOString() });
    expect(again.error).toBeNull();
    expect(again.data).toBe(false);
    const listed = await db.rpc("billing_cancel_queue_system", { p_action: "list", p_sub: null as never, p_now: new Date().toISOString() });
    expect(listed.error).toBeNull();
    expect((listed.data as Array<{ subscription_id: string }>).map((x) => x.subscription_id)).not.toContain(id);
  });

  it("'failed' adds one attempt and leaves the row queued", async () => {
    const id = subId("b");
    queue(id);
    const db = getAdminClient();
    const failed = await db.rpc("billing_cancel_queue_system", { p_action: "failed", p_sub: id, p_now: new Date().toISOString() });
    expect(failed.error).toBeNull();
    expect(failed.data).toBe(true);
    expect(row(id)).toEqual({ done: false, attempts: 1 });
  });
});

describe("billing.housekeeping cancels a queued subscription once, then stops (000207)", () => {
  it("first run: cancelled at the provider and marked done; second run: not listed, not cancelled again", async () => {
    const id = subId("c");
    queue(id);
    const cancels: string[] = [];
    const provider = {
      fetchSubscription: async (sid: string) => {
        // Only this spec's id is known; anything else (another spec's queued row) is left alone (no provider_not_found).
        if (sid !== id) throw new BillingProviderError("provider_unavailable", true);
        return { id: sid, status: cancels.includes(sid) ? "cancelled" : "active" } as unknown as ProviderSubscription;
      },
      cancelSubscription: async (sid: string) => {
        cancels.push(sid);
        return { id: sid, status: "cancelled" } as unknown as ProviderSubscription;
      },
    } as unknown as BillingProvider;
    const handler = createBillingHousekeepingHandler({ provider: () => provider });
    const ctx: JobContext = { db: getAdminClient() as never, signal: new AbortController().signal, now: () => new Date() };
    const job: ClaimedJob = {
      id: randomUUID(),
      kind: "billing.housekeeping",
      tenantId: null,
      payload: {},
      attempts: 1,
      maxAttempts: 8,
      leaseToken: randomUUID(),
      runAt: new Date().toISOString(),
    };

    await handler.run(job, {}, ctx);
    expect(cancels.filter((x) => x === id)).toHaveLength(1);
    expect(row(id).done, "the done marker is written").toBe(true);

    await handler.run(job, {}, ctx);
    expect(cancels.filter((x) => x === id), "not cancelled again on the next run").toHaveLength(1);
  });
});

describe("the 50-attempt cap is reachable now, and never silent (000207)", () => {
  it("the last failed attempt raises billing.cancel_queue_exhausted and the row leaves the list", async () => {
    const id = subId("x");
    queue(id);
    psql(`update billing_internal.subscriptions_to_cancel set attempts = 49 where provider_subscription_id = '${id}'`);
    const provider = {
      fetchSubscription: async () => {
        throw new BillingProviderError("provider_unavailable", true);
      },
      cancelSubscription: async () => {
        throw new BillingProviderError("provider_unavailable", true);
      },
    } as unknown as BillingProvider;
    const errors = vi.spyOn(log, "error");
    try {
      const handler = createBillingHousekeepingHandler({ provider: () => provider });
      const ctx: JobContext = { db: getAdminClient() as never, signal: new AbortController().signal, now: () => new Date() };
      const job: ClaimedJob = {
        id: randomUUID(),
        kind: "billing.housekeeping",
        tenantId: null,
        payload: {},
        attempts: 1,
        maxAttempts: 8,
        leaseToken: randomUUID(),
        runAt: new Date().toISOString(),
      };
      const result = await handler.run(job, {}, ctx);
      expect(result.outcome).toBe("retry");
      expect(row(id)).toEqual({ done: false, attempts: 50 });
      expect(errors.mock.calls.some(([fields]) => (fields as { event?: string }).event === "billing.cancel_queue_exhausted")).toBe(true);
      const listed = await getAdminClient().rpc("billing_cancel_queue_system", { p_action: "list", p_sub: null as never, p_now: new Date().toISOString() });
      expect((listed.data as Array<{ subscription_id: string }>).map((x) => x.subscription_id)).not.toContain(id);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("the queue stays closed to API roles (000207)", () => {
  const id = () => subId("z");
  it.each(["anon", "authenticated"] as const)("%s cannot call the RPC, the definer helper, or touch the table", (role) => {
    const sub = id();
    expect(asRole(role, `select public.billing_cancel_queue_system('done', '${sub}', now())`)).toMatch(/permission denied/);
    expect(asRole(role, `select public.billing_cancel_queue_system('list', null, now())`)).toMatch(/permission denied/);
    expect(asRole(role, `select billing_internal.cancel_queue_mark('${sub}', true, now())`)).toMatch(/permission denied/);
    expect(asRole(role, `select count(*) from billing_internal.subscriptions_to_cancel`)).toMatch(/permission denied/);
    expect(asRole(role, `update billing_internal.subscriptions_to_cancel set done_at = now()`)).toMatch(/permission denied/);
  });

  it("the service role still holds no direct write on the table (only the helper's two writes)", () => {
    expect(asRole("service_role", `update billing_internal.subscriptions_to_cancel set done_at = now()`)).toMatch(/permission denied/);
    expect(asRole("service_role", `delete from billing_internal.subscriptions_to_cancel`)).toMatch(/permission denied/);
    expect(asRole("service_role", `insert into billing_internal.subscriptions_to_cancel (provider_subscription_id, reason) values ('sub_x', 'manual')`)).toMatch(
      /permission denied/,
    );
  });

  it("the helper refuses an end-user JWT even under the service role setting", () => {
    expect(
      asRole(
        "service_role",
        `select set_config('request.jwt.claims', '{"sub":"${randomUUID()}"}', true); select billing_internal.cancel_queue_mark('${id()}', true, now())`,
      ),
    ).toMatch(/ACTOR_INVALID/);
  });
});
