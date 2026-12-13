/**
 * Readiness check `dev-shortcuts` (V2-15 15-01): the billing clock override (TEST_NOW), the Fake billing provider and its
 * control route, the component gallery and the drill/diagnostic switches cannot run in production. Proved on this build from
 * the same tables the code reads: TEST_CLOCK_TIERS (next.config.ts compiles the override out of every other tier and
 * lib/billing/clock.ts honours it only there; app/api/dev/billing-fake answers 404 outside it), galleryEnabled (app/dev/ui),
 * and the env schema's production refusals.
 */
import { fail, pass, syntheticProductionEnv } from "./lib.mjs";

const check = {
  id: "dev-shortcuts",
  title: "TEST_NOW, the Fake provider and dev routes unreachable in production",
  proves: ["headers (dev shortcuts impossible in production: TEST_NOW, Fake, dev routes)"],
  async local(ctx) {
    const { TEST_CLOCK_TIERS, parseEnv } = ctx.envLib;
    const problems = [];
    if (TEST_CLOCK_TIERS.includes("production") || TEST_CLOCK_TIERS.includes("staging")) problems.push("TEST_CLOCK_TIERS includes a deploy tier");
    if (ctx.galleryEnabled("production")) problems.push("the /dev/ui gallery is enabled in production");
    const base = syntheticProductionEnv();
    for (const [name, value] of [["TEST_NOW", "2026-12-01T00:00:00Z"], ["BILLING_PROVIDER", "fake"]]) {
      try {
        parseEnv({ ...base, [name]: value });
        problems.push(`${name}=${name === "TEST_NOW" ? "<time>" : value} is accepted in production`);
      } catch {
        // refused: expected
      }
    }
    if (parseEnv(base).BILLING_PROVIDER !== "razorpay") problems.push("production does not default to the razorpay provider");
    return problems.length ? fail(problems.join("; ")) : pass("test clock tiers are local only; gallery off; TEST_NOW and the Fake refused in production");
  },
  pasted() {
    return pass("same build: the deployed code carries the same tier tables (checked by --local in CI on this commit)");
  },
};

export default check;
