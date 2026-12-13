/**
 * Readiness check `env-schema` (V2-15 15-01): this build's env schema (lib/env.ts) accepts a complete synthetic production
 * profile and refuses every production misconfiguration the plan names. Production itself: the deploy cannot build or boot
 * with a broken environment (next.config.ts and instrumentation.ts call the same schema, P1-15), so a green production
 * deployment proves the line there.
 */
import { fail, info, pass, syntheticProductionEnv } from "./lib.mjs";

/** [label, overrides, key the schema must name]. Synthetic values only (assembled at run time). */
export function refusalCases() {
  const testKey = ["rzp", "test", "MARKERready01"].join("_");
  return [
    ["Razorpay test-mode key (rzp_test_)", { RAZORPAY_KEY_ID: testKey }, "RAZORPAY_KEY_ID"],
    ["Fake billing provider", { BILLING_PROVIDER: "fake" }, "BILLING_PROVIDER"],
    ["TEST_NOW billing clock", { TEST_NOW: "2026-12-01T00:00:00Z" }, "TEST_NOW"],
    ["messaging sink", { MESSAGING_PROVIDER: "sink" }, "MESSAGING_PROVIDER"],
    ["messaging dev logger", { MESSAGING_PROVIDER: "dev" }, "MESSAGING_PROVIDER"],
    ["Mailpit email", { EMAIL_PROVIDER: "mailpit", MAILPIT_API_URL: "http://127.0.0.1:54324" }, "EMAIL_PROVIDER"],
    ["email disabled", { EMAIL_PROVIDER: "disabled" }, "EMAIL_PROVIDER"],
    ["loopback Supabase URL", { NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321" }, "NEXT_PUBLIC_SUPABASE_URL"],
    ["loopback app URL", { NEXT_PUBLIC_APP_URL: "http://localhost:3000" }, "NEXT_PUBLIC_APP_URL"],
    ["JOBS_RUNNER_SECRET equal to CRON_SECRET", { JOBS_RUNNER_SECRET: "MARKER-readiness-cron-secret-0123456789abcdef" }, "JOBS_RUNNER_SECRET"],
    ["OPS_ALERT_EMAIL missing", { OPS_ALERT_EMAIL: undefined }, "OPS_ALERT_EMAIL"],
    ["job drills on", { JOBS_DRILL_ENABLED: "true" }, "JOBS_DRILL_ENABLED"],
    ["diagnostic error route on", { DIAG_ERROR_ROUTE_ENABLED: "true" }, "DIAG_ERROR_ROUTE_ENABLED"],
    ["development server (NODE_ENV=development)", { NODE_ENV: "development" }, "NODE_ENV"],
    ["one value in two secrets", { MSG91_WEBHOOK_SECRET: "MARKER-readiness-error-ingest-0123456789" }, "ERROR_INGEST_KEY"],
    ["Razorpay key without its webhook secret", { RAZORPAY_WEBHOOK_SECRET: undefined }, "RAZORPAY_WEBHOOK_SECRET"],
    ["breached-password check off", { PWNED_CHECK: "off" }, "PWNED_CHECK"],
    ["Vertex stub URL", { AI_VERTEX_BASE_URL: "http://127.0.0.1:9999" }, "AI_VERTEX_BASE_URL"],
    ["Vercel preview deployment", { VERCEL_ENV: "preview" }, "VERCEL_ENV"],
  ];
}

const check = {
  id: "env-schema",
  title: "Production env schema: complete profile accepted, every misconfiguration refused",
  proves: ["headers (dev shortcuts impossible in production: env schema)"],
  async local(ctx) {
    const { parseEnv, EnvConfigError } = ctx.envLib;
    const base = syntheticProductionEnv();
    try {
      parseEnv(base);
    } catch (e) {
      return fail(`the complete synthetic production profile is refused: ${e instanceof EnvConfigError ? e.issues.join("; ") : "error"}`);
    }
    const accepted = [];
    for (const [label, overrides, key] of refusalCases()) {
      try {
        parseEnv({ ...base, ...overrides });
        accepted.push(label);
      } catch (e) {
        if (!(e instanceof EnvConfigError) || !e.issues.some((i) => i.startsWith(`${key}:`))) accepted.push(`${label} (refused without naming ${key})`);
      }
    }
    if (accepted.length) return fail(`accepted in production: ${accepted.join(", ")}`);
    return pass(`complete profile accepted; ${refusalCases().length} production misconfigurations refused`);
  },
  pasted() {
    return info("proved on production by the deployment building and booting (next.config.ts and instrumentation.ts run the schema)");
  },
};

export default check;
