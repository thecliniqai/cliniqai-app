/**
 * V2-15 15-01: the production tier of the env schema (lib/env.ts), one case per refusal the plan names (production refuses a
 * Razorpay test key, the Fake, TEST_NOW, the messaging sink and dev logger, Mailpit, loopback URLs, a runner secret equal to the
 * cron secret, a missing ops alert address, the drill and diagnostic switches, a development server, one value in two
 * secrets, a Razorpay key without its webhook secret, ...). The profile and the cases are the readiness checker's own
 * (scripts/prod/checks/{lib,env-schema}.mjs), so the checker and this spec cannot drift apart. Every value is a synthetic
 * marker; the thrown text names keys only, never a value.
 *
 * Fails-without (15-PLAN execution rule): with the `rzp_test_` refusal removed from lib/env.ts the first case fails, i.e. the
 * production environment accepts a test key (recorded in .planning/phases/15-production-readiness-uat-launch/lanes/15-C1-NOTES.md).
 */
import { describe, expect, it } from "vitest";
import { EnvConfigError, parseEnv, type EnvSource } from "@/lib/env";
import { refusalCases } from "@/scripts/prod/checks/env-schema.mjs";
import { syntheticProductionEnv } from "@/scripts/prod/checks/lib.mjs";

const PRODUCTION: EnvSource = syntheticProductionEnv();

function issuesOf(source: EnvSource): string[] {
  try {
    parseEnv(source);
  } catch (e) {
    expect(e).toBeInstanceOf(EnvConfigError);
    const err = e as EnvConfigError;
    for (const value of Object.values(source)) {
      if (value && value.length >= 8 && value.includes("MARKER")) expect(err.message).not.toContain(value);
    }
    return err.issues;
  }
  return [];
}

describe("production env schema (V2-15 15-01)", () => {
  it("the complete synthetic production profile parses: Resend email, live Razorpay key, real messaging, API v1 off", () => {
    const env = parseEnv(PRODUCTION);
    expect(env.APP_ENV).toBe("production");
    expect(env.EMAIL_PROVIDER).toBe("resend");
    expect(env.BILLING_PROVIDER).toBe("razorpay");
    expect(env.RAZORPAY_KEY_ID?.startsWith("rzp_live_")).toBe(true);
    expect(env.API_V1_ENABLED).toBe(false);
    expect(env.TEST_NOW).toBeUndefined();
  });

  it("a Razorpay test-mode key (rzp_test_) is refused in production, naming the key and never the value", () => {
    const testKey = ["rzp", "test", "MARKERprod001"].join("_");
    const issues = issuesOf({ ...PRODUCTION, RAZORPAY_KEY_ID: testKey });
    expect(issues).toEqual(["RAZORPAY_KEY_ID: must not be a test-mode key (rzp_test_) in production"]);
    expect(issues.join("\n")).not.toContain(testKey);
  });

  it.each(refusalCases().map(([label, overrides, key]) => [label, key, overrides] as const))(
    "production refuses: %s (names %s)",
    (_label, key, overrides) => {
      const issues = issuesOf({ ...PRODUCTION, ...(overrides as EnvSource) });
      expect(issues.some((i) => i.startsWith(`${key as string}:`)), `expected an issue for ${String(key)}, got:\n${issues.join("\n")}`).toBe(true);
    },
  );

  it("APP_ENV=production needs NODE_ENV=production (no development server with production secrets)", () => {
    expect(issuesOf({ ...PRODUCTION, NODE_ENV: "development" })).toContain(
      "NODE_ENV: must be production when APP_ENV=production (no development server with production secrets)",
    );
    expect(issuesOf({ ...PRODUCTION, NODE_ENV: undefined })).toContain(
      "NODE_ENV: must be production when APP_ENV=production (no development server with production secrets)",
    );
  });

  it("one value in two production secrets is refused naming both keys; pairs with their own rule keep that rule's message", () => {
    expect(issuesOf({ ...PRODUCTION, MSG91_WEBHOOK_SECRET: PRODUCTION.ERROR_INGEST_KEY })).toEqual([
      "ERROR_INGEST_KEY: must differ from MSG91_WEBHOOK_SECRET in production (each secret its own value)",
    ]);
    expect(issuesOf({ ...PRODUCTION, JOBS_RUNNER_SECRET: PRODUCTION.CRON_SECRET })).toEqual([
      "JOBS_RUNNER_SECRET: must differ from CRON_SECRET (a dedicated runner secret, R-16)",
    ]);
    // Staging may share (its own rules only): the reuse rule is production-only.
    const staging = { ...PRODUCTION, APP_ENV: "staging", RAZORPAY_KEY_ID: undefined, RAZORPAY_KEY_SECRET: undefined, RAZORPAY_WEBHOOK_SECRET: undefined };
    expect(issuesOf(staging)).toEqual([]);
    expect(issuesOf({ ...staging, MSG91_WEBHOOK_SECRET: PRODUCTION.ERROR_INGEST_KEY })).toEqual([]);
  });

  it("a Razorpay key without its webhook secret is refused; no key at all is the comp-fallback state and parses", () => {
    // Without BILLING_PROVIDER set explicitly only the new rule speaks (before 15-01 this booted with no webhook secret).
    expect(issuesOf({ ...PRODUCTION, BILLING_PROVIDER: undefined, RAZORPAY_WEBHOOK_SECRET: undefined })).toEqual([
      "RAZORPAY_WEBHOOK_SECRET: required in production when a Razorpay key is set",
    ]);
    const noBilling = { ...PRODUCTION, BILLING_PROVIDER: undefined, RAZORPAY_KEY_ID: undefined, RAZORPAY_KEY_SECRET: undefined, RAZORPAY_WEBHOOK_SECRET: undefined };
    expect(issuesOf(noBilling)).toEqual([]);
  });

  it("OPS_ALERT_EMAIL is required in production (and must be an address)", () => {
    expect(issuesOf({ ...PRODUCTION, OPS_ALERT_EMAIL: undefined })).toContain("OPS_ALERT_EMAIL: required in production (R-1)");
    expect(issuesOf({ ...PRODUCTION, OPS_ALERT_EMAIL: "not-an-address" }).some((i) => i.startsWith("OPS_ALERT_EMAIL:"))).toBe(true);
  });
});
