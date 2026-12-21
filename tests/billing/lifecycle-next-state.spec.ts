/**
 * V2-13b 13B-01 (D-6; SUB §11 "Pure unit"): the lifecycle case table against `nextState` (lib/billing/lifecycle.ts). The same table's
 * `sql: true` rows run against billing_internal.provider_next_state in lifecycle-next-state-db.spec.ts.
 */
import { describe, expect, it } from "vitest";
import { accessEndsAt, DEFAULT_LIFECYCLE_CONFIG, incompleteState, nextState, trialAnchor } from "@/lib/billing/lifecycle";
import { NEXT_STATE_CASES, normalise, P1_END, START, T0 } from "./next-state-cases";

describe("nextState: the lifecycle case table (TypeScript)", () => {
  it("covers every transition T1-T12 and the provider-only ones", () => {
    const seen = new Set(NEXT_STATE_CASES.map((c) => c.transition).filter(Boolean));
    for (const t of ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12", "CANCEL", "RENEW", "RESCHEDULE", "CHARGE_AFTER_CANCEL"]) {
      expect(seen.has(t as never), t).toBe(true);
    }
  });

  it.each(NEXT_STATE_CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const result = nextState(c.state, c.event, new Date(c.now), c.cfg);
    expect(result.transition).toBe(c.transition);
    if (c.transition === null) {
      expect(normalise(result.state as never)).toEqual(normalise(c.state as never));
      expect(result.event_type).toBeNull();
      return;
    }
    expect(result.event_type).toMatch(/^[a-z]+(\.[a-z_]+)+$/);
    const got = normalise(result.state as never);
    const want = normalise({ ...result.state, ...c.expect } as never);
    expect(got).toEqual(want);
    // Applying the same provider snapshot to the result changes nothing (idempotent under duplicates).
    if (c.event.kind === "provider") {
      const again = nextState(result.state, c.event, new Date(c.now), c.cfg);
      expect(again.transition).toBeNull();
    }
  });
});

describe("the SUB §4 anchor and the §6.2 access table", () => {
  it("T0 10 Nov 15:20 IST → first charge 24 Nov 10:00 IST; just before IST midnight still counts the same day", () => {
    expect(new Date(trialAnchor(T0, 14)).toISOString()).toBe(new Date(START).toISOString());
    // 10 Nov 23:59 IST = 10 Nov 18:29 UTC; 11 Nov 00:01 IST = 10 Nov 18:31 UTC → the next day.
    expect(new Date(trialAnchor(Date.parse("2026-11-10T18:29:00Z"), 14)).toISOString()).toBe("2026-11-24T04:30:00.000Z");
    expect(new Date(trialAnchor(Date.parse("2026-11-10T18:31:00Z"), 14)).toISOString()).toBe("2026-11-25T04:30:00.000Z");
  });

  it("access_ends_at: buffer only while a charge is pending, none once cancelling; past_due = least(grace, halted)", () => {
    const base = { ...incompleteState(), trial_end: new Date(START).toISOString(), current_period_end: new Date(P1_END).toISOString() };
    const cfg = DEFAULT_LIFECYCLE_CONFIG;
    expect(accessEndsAt({ ...base, status: "trialing" }, cfg)).toBe(new Date(START + 86_400_000).toISOString());
    expect(accessEndsAt({ ...base, status: "trialing", cancel_at_period_end: true }, cfg)).toBe(new Date(START).toISOString());
    expect(accessEndsAt({ ...base, status: "active" }, cfg)).toBe(new Date(P1_END + 86_400_000).toISOString());
    expect(accessEndsAt({ ...base, status: "active", cancel_at_period_end: true }, cfg)).toBe(new Date(P1_END).toISOString());
    expect(
      accessEndsAt({ ...base, status: "past_due", grace_until: "2026-11-28T04:30:00.000Z", halted_at: "2026-11-27T00:00:00.000Z" }, cfg),
    ).toBe("2026-11-27T00:00:00.000Z");
  });
});
