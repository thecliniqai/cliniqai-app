/**
 * CLQ-23 (SUB §6.2, §6.3 T3): the effective-state case table against `effectiveState` and `accessLevelAt` (lib/billing/lifecycle.ts).
 * The same rows run against the SQL twin in effective-state-db.spec.ts.
 */
import { describe, expect, it } from "vitest";
import { accessLevelAt, effectiveState } from "@/lib/billing/lifecycle";
import { EFFECTIVE_CASES } from "./effective-state-cases";

describe("effectiveState / accessLevelAt: no lock without the grace, whether or not the lifecycle job ran", () => {
  it.each(EFFECTIVE_CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const now = new Date(c.now);
    const state = effectiveState(c.state, now, c.cfg);
    expect(state.status).toBe(c.status);
    if (c.accessEndsAt) expect(Date.parse(state.access_ends_at ?? "")).toBe(Date.parse(c.accessEndsAt));
    expect(accessLevelAt(c.state, now, c.cfg, c.compUntil)).toBe(c.level);
    // Settling is idempotent: the effective state is its own effective state.
    expect(effectiveState(state, now, c.cfg)).toEqual(state);
  });
});
