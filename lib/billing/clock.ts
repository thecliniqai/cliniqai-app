import "server-only";

/**
 * The billing clock (V2-13b 13B-01, D-3; SUB §10.3, §11; threat T-13B-05).
 *
 * Every billing decision taken in TypeScript (the sync job's `p_now`, the Fake's charge times, later the lifecycle e2e) reads the
 * time here, never `Date.now()` directly. The override is honoured only when BOTH hold:
 *   1. the build may carry it: `testClockCompiledIn()` (next.config.ts inlines `CLINICOS_TEST_CLOCK=off` into staging and
 *      production builds, so the branch below is dead code there);
 *   2. the runtime tier is a local one (`TEST_CLOCK_TIERS`: development, test, e2e, ci); the env schema also refuses `TEST_NOW`
 *      in staging and production.
 * The override is `setTestNow()` (the Fake's dev control route, specs) or else `TEST_NOW` from the environment.
 */
import { TEST_CLOCK_TIERS } from "@/lib/env";
import { serverEnv, testClockCompiledIn } from "@/lib/env-server";

const OVERRIDE = Symbol.for("clinicos.billing.testNow");
type Holder = { [OVERRIDE]?: number | null };

/** True when this process may honour a billing clock override (both gates above). */
export function testClockAllowed(): boolean {
  if (!testClockCompiledIn()) return false;
  return TEST_CLOCK_TIERS.includes(serverEnv().APP_ENV);
}

/** The billing "now". */
export function billingNow(): Date {
  if (!testClockAllowed()) return new Date();
  const held = (globalThis as Holder)[OVERRIDE];
  if (typeof held === "number") return new Date(held);
  const fromEnv = serverEnv().TEST_NOW;
  if (fromEnv) {
    const t = Date.parse(fromEnv);
    if (Number.isFinite(t)) return new Date(t);
  }
  return new Date();
}

/** Moves the billing clock (null: back to `TEST_NOW` / the wall clock). Refused where the override is not allowed. */
export function setTestNow(at: Date | null): void {
  if (!testClockAllowed()) throw new Error("billing clock override not allowed");
  (globalThis as Holder)[OVERRIDE] = at === null ? null : at.getTime();
}
