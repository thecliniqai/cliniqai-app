/**
 * Shared helpers of the production readiness checker (V2-15 15-01; scripts/prod/check-readiness.mjs).
 *
 * - `localPsql(sql)`: one query against the LOCAL Supabase stack only, through `docker exec` into the Postgres container
 *   named after `supabase/config.toml`'s `project_id` (the tests/setup/cron-pause.ts pattern). No URL, no password, no
 *   network: the checker cannot reach a hosted project from here by construction.
 * - `syntheticProductionEnv()`: a complete production-tier environment made of synthetic values (assembled at run time so
 *   no key-shaped literal sits in the repository), used to prove the env schema's production rules in this build.
 * - `result()` / `pass()` / `fail()` / `info()`: the uniform check result.
 * No value this module handles is real; nothing here reads a `.env*` file.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** `supabase_db_<project_id>` from supabase/config.toml (the lane's own stack when the worktree is offset). */
export function localDbContainer(root = ROOT) {
  const toml = fs.readFileSync(path.join(root, "supabase/config.toml"), "utf8");
  const projectId = /^project_id\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
  if (!projectId || !/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("project_id not found in supabase/config.toml");
  return `supabase_db_${projectId}`;
}

/** Rows of `sql` on the local stack as arrays of fields (unaligned, `|`-separated). Throws on a SQL error. */
export function localPsql(sql, root = ROOT) {
  const out = execFileSync(
    "docker",
    ["exec", localDbContainer(root), "psql", "-U", "postgres", "-X", "-v", "ON_ERROR_STOP=1", "-qAt", "-F", "|", "-c", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return out
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => l.split("|"));
}

/** A complete synthetic production profile (every rule met). Every value is a marker; none is real. */
export function syntheticProductionEnv() {
  const j = (...parts) => parts.join("_");
  return {
    NODE_ENV: "production",
    APP_ENV: "production",
    NEXT_PUBLIC_SUPABASE_URL: "https://db.synthetic-project.example.org",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: j("sb", "publishable", "MARKER-readiness-publishable"),
    SUPABASE_SECRET_KEY: j("sb", "secret", "MARKER-readiness-secret-key"),
    NEXT_PUBLIC_APP_URL: "https://app.synthetic-clinic.example.org",
    CRON_SECRET: "MARKER-readiness-cron-secret-0123456789abcdef",
    JOBS_RUNNER_SECRET: "MARKER-readiness-runner-secret-0123456789abcdef",
    OPS_ALERT_EMAIL: "ops-alerts@synthetic-clinic.example.org",
    MESSAGING_PROVIDER: "msg91",
    MSG91_AUTH_KEY: "MARKER-readiness-msg91-auth",
    MSG91_INTEGRATED_NUMBER: "910000000001",
    MSG91_WEBHOOK_SECRET: "MARKER-readiness-msg91-webhook",
    ERROR_INGEST_KEY: "MARKER-readiness-error-ingest-0123456789",
    SESSION_CONTEXT_SECRET: "MARKER-readiness-session-context-0123456789",
    RATE_LIMIT_KEY_SECRET: "MARKER-readiness-rate-limit-key-0123456789",
    // D-1 (PO 2026-11-13): Resend through UAT.
    EMAIL_PROVIDER: "resend",
    EMAIL_FROM: "no-reply@auth.synthetic-clinic.example.org",
    RESEND_API_KEY: j("re", "MARKERreadinessResendKey00"),
    SEND_EMAIL_HOOK_SECRET: `v1,whsec_${Buffer.from("MARKER-readiness-hook-key-012345").toString("base64")}`,
    PWNED_CHECK: "on",
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: "0xMARKER-readiness-turnstile-site",
    TURNSTILE_SECRET_KEY: ["0x", "MARKER-readiness-turnstile-secret"].join(""),
    BILLING_PROVIDER: "razorpay",
    RAZORPAY_KEY_ID: j("rzp", "live", "MARKERready01"),
    RAZORPAY_KEY_SECRET: "MARKER-readiness-razorpay-key-secret",
    RAZORPAY_WEBHOOK_SECRET: "MARKER-readiness-razorpay-webhook-secret",
  };
}

/** The Razorpay key mode of a key id, without the key: `live`, `test`, or `off` (unset / not a Razorpay key). */
export function razorpayKeyMode(keyId) {
  if (typeof keyId !== "string") return "off";
  if (/^rzp_live_[A-Za-z0-9]{6,40}$/.test(keyId)) return "live";
  if (/^rzp_test_[A-Za-z0-9]{6,40}$/.test(keyId)) return "test";
  return "off";
}

export const pass = (detail) => ({ status: "pass", detail });
export const fail = (detail) => ({ status: "fail", detail });
export const info = (detail) => ({ status: "info", detail });
