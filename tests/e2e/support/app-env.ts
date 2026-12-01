/**
 * The e2e app server's environment (V2-02 plan 02-03a, ruling RL-16).
 *
 * `buildAppServerEnv()` returns a NEW object: it never spreads `process.env`. Only a handful of OS variables are
 * copied; everything the app reads is set explicitly to a local-stack or offline value, and the result must pass
 * `assertLocalAppServerEnv` (the test-lane rules with `NODE_ENV=production` allowed). `__NEXT_PROCESSED_ENV=true`
 * stops `@next/env` from filling anything from a developer's `.env*` files (pinned by
 * tests/setup/next-env-flag.spec.ts), and `NODE_OPTIONS` preloads the server-side socket guard (and, 06-09d, the
 * per-device Auth refresh fault hook, `server-auth-faults.cjs`; V2-09e 09E-01, the latency injection, `server-latency.cjs`). The local stack's
 * keys come from `npx supabase status` (never from the shell or a file).
 *
 * Plain Node + relative imports only: used by the Playwright config, `build.ts`/`serve.ts` (via tsx) and Vitest.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import {
  E2E_APP_ENV,
  E2E_DEPLOYMENT_ID,
  E2E_PWNED_API_BASE_URL,
  E2E_TURNSTILE_SITE_KEY,
  E2E_TURNSTILE_VERIFY_URL,
  E2E_VERTEX_PROJECT,
  E2E_VERTEX_STUB_URL,
  LOCAL_ERROR_INGEST_KEY,
  LOCAL_SESSION_CONTEXT_SECRET,
  LOCAL_RATE_LIMIT_KEY_SECRET,
  LOCAL_JOBS_RUNNER_SECRET,
  LOCAL_MSG91_WEBHOOK_SECRET,
  LOCAL_RAZORPAY_WEBHOOK_SECRET,
  LOCAL_MAILPIT_API_URL,
  LOCAL_SUPABASE_API_URL,
  lanePortOffset,
  LOCAL_OPS_ALERT_EMAIL,
  LOCAL_SEND_EMAIL_HOOK_SECRET,
  TURNSTILE_PASS_SECRET_KEY,
  assertLocalAppServerEnv,
  loadLocalStackKeys,
  type EnvMap,
} from "../../setup/test-env";

export const ROOT = path.resolve(__dirname, "../../..");

/** Never 3000, where a developer's `next dev` (which reads `.env`) may be running. */
export const E2E_HOST = "127.0.0.1";
export const E2E_PORT = 3100 + lanePortOffset();
export const E2E_BASE_URL = `http://${E2E_HOST}:${E2E_PORT}`;
export const LOCAL_SUPABASE_URL = LOCAL_SUPABASE_API_URL;
/** The e2e server's cron bearer (synthetic); `POST /api/diag/error` authenticates with it (03-09b). */
export const E2E_CRON_SECRET = "e2e-not-real";
/** V2-04 04-02: the e2e server's `/api/jobs/run` bearer (the lane's synthetic one; the guard allows no other). */
export const E2E_JOBS_RUNNER_SECRET = LOCAL_JOBS_RUNNER_SECRET;
/** V2-11 11-05 (journey 10): the e2e server's messaging webhook secret (a placeholder; the guard allows no other). */
export const E2E_MSG91_WEBHOOK_SECRET = LOCAL_MSG91_WEBHOOK_SECRET;
/** The e2e server's auth-email sender address (03-11b; Mailpit accepts any). */
export const E2E_EMAIL_FROM = "no-reply@auth.example.com";

export const SERVER_NET_GUARD = path.join(ROOT, "tests/e2e/support/server-net-guard.cjs");
/** V2-06 06-09d: per-device Auth refresh faults for the server (rule files; a no-op without one). */
export const SERVER_AUTH_FAULTS = path.join(ROOT, "tests/e2e/support/server-auth-faults.cjs");
/** V2-09e 09E-01 (R-3): per-call latency for the server's Supabase calls (a rule file; a no-op without one). */
export const SERVER_LATENCY = path.join(ROOT, "tests/e2e/support/server-latency.cjs");
/** Written by `npm run e2e:build` after a guarded build passed the output scan; `serve.ts` refuses without it. */
export const BUILD_STAMP_FILE = path.join(ROOT, ".next/e2e-build-stamp.json");
export const BUILD_ID_FILE = path.join(ROOT, ".next/BUILD_ID");

/** OS variables the server needs to run at all. Nothing else is inherited. */
const INHERITED = ["PATH", "HOME", "TMPDIR", "LANG", "CI"] as const;

export interface LocalStackKeys {
  anonKey: string;
  serviceRoleKey: string;
}

/** The running local stack's keys, read from `npx supabase status -o env` into a private map. */
export function readLocalStackKeys(
  root: string = ROOT,
  readStatus?: (cwd: string) => string,
): LocalStackKeys {
  const keys: EnvMap = {};
  loadLocalStackKeys(root, keys, readStatus);
  return { anonKey: keys.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, serviceRoleKey: keys.SUPABASE_SECRET_KEY! };
}

export interface AppServerEnvOptions {
  /** Where the OS variables are copied from (default `process.env`). */
  source?: EnvMap;
  /** Local-stack keys (default: read from the running stack). */
  keys?: LocalStackKeys;
}

/** The complete, explicit environment for `next build` and `next start` in the e2e lane. Throws if unsafe. */
export function buildAppServerEnv(options: AppServerEnvOptions = {}): EnvMap {
  const source = options.source ?? process.env;
  const keys = options.keys ?? readLocalStackKeys();
  const env: EnvMap = {};
  for (const key of INHERITED) {
    const value = source[key];
    if (value) env[key] = value;
  }
  Object.assign(env, {
    NODE_ENV: "production",
    // V2-03 03-01 (R-11, K-6): a production build with offline providers and loopback URLs is the `e2e` tier.
    APP_ENV: E2E_APP_ENV,
    __NEXT_PROCESSED_ENV: "true",
    NEXT_TELEMETRY_DISABLED: "1",
    NEXT_PUBLIC_SUPABASE_URL: LOCAL_SUPABASE_URL,
    SUPABASE_URL: LOCAL_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: keys.anonKey,
    SUPABASE_SECRET_KEY: keys.serviceRoleKey,
    NEXT_PUBLIC_APP_URL: E2E_BASE_URL,
    // V2-04 04-03a (R-9): a runner pass in e2e sends nothing and writes no .planning/dev-messages.txt.
    MESSAGING_PROVIDER: "sink",
    MSG91_AUTH_KEY: "x",
    // V2-11 11-05 (journey 10, D-14): the delivery-report webhook verifies the synthetic secret; the provider stays `sink` (no network).
    MSG91_WEBHOOK_SECRET: E2E_MSG91_WEBHOOK_SECRET,
    // V2-13b 13B-02 (D-19, 13B-01 FF-6): the in-process Fake provider; its checkout and webhooks sign with this synthetic secret
    // (no Razorpay key, no network).
    BILLING_PROVIDER: "fake",
    RAZORPAY_WEBHOOK_SECRET: LOCAL_RAZORPAY_WEBHOOK_SECRET,
    // V2-12B 12B-03 (D-5): the AI gateway runs against the loopback Vertex stub global setup starts (no key, the synthetic project); the
    // platform kill switch, the clinic's opt-in and the entitlement still decide per call, as in production.
    AI_ENABLED: "true",
    AI_PROVIDER: "vertex",
    GOOGLE_VERTEX_PROJECT: E2E_VERTEX_PROJECT,
    GOOGLE_VERTEX_LOCATION: "asia-south1",
    AI_MODEL_ID: "gemini-3.5-flash-lite",
    AI_VERTEX_BASE_URL: E2E_VERTEX_STUB_URL,
    API_V1_ENABLED: "false",
    CRON_SECRET: E2E_CRON_SECRET,
    // V2-03 03-09b (R-18): the sink is on (synthetic key, its hash installed by global setup) and so is the
    // diagnostic error route that proves it end to end (tests/e2e/observability/error-sink.spec.ts).
    ERROR_INGEST_KEY: LOCAL_ERROR_INGEST_KEY,
    DIAG_ERROR_ROUTE_ENABLED: "true",
    // V2-09d: the signed session-context cookie is on (synthetic key), as on staging and production.
    SESSION_CONTEXT_SECRET: LOCAL_SESSION_CONTEXT_SECRET,
    // V2-12A 12A-06a (M-2): the per-address rate-limit keys are HMACs under the local synthetic key.
    RATE_LIMIT_KEY_SECRET: LOCAL_RATE_LIMIT_KEY_SECRET,
    // V2-04 04-02: the job runner route answers the synthetic bearer and runs the drill kinds
    // (tests/e2e/jobs/run-route.spec.ts; scripts/ops/scheduler-local-e2e.ts drives it from pg_cron on macOS).
    JOBS_RUNNER_SECRET: E2E_JOBS_RUNNER_SECRET,
    JOBS_DRILL_ENABLED: "true",
    // V2-04 04-04 (R-1): alert.notify jobs the runner claims email the synthetic ops inbox through Mailpit.
    OPS_ALERT_EMAIL: LOCAL_OPS_ALERT_EMAIL,
    // V2-03 03-11b: the Send Email hook route verifies with the local synthetic secret and delivers to the local
    // Mailpit (tests/e2e/auth/send-email-hook.spec.ts). Local GoTrue keeps its own SMTP path (hook off in config.toml).
    // V2-04 04-00b: the e2e server stays on Mailpit; RESEND_API_KEY is never set here (the guard forbids it in every
    // test lane). The Resend sender is proven against a loopback fake in Vitest (tests/auth/send-email-hook-resend.spec.ts).
    EMAIL_PROVIDER: "mailpit",
    MAILPIT_API_URL: LOCAL_MAILPIT_API_URL,
    EMAIL_FROM: E2E_EMAIL_FROM,
    SEND_EMAIL_HOOK_SECRET: LOCAL_SEND_EMAIL_HOOK_SECRET,
    // V2-03 03-12a (FT-05): the breached-password check is on, against the loopback fake range API that global setup
    // starts (tests/e2e/support/pwned-range-server.ts); J-A4/J-A5 prove a listed password is refused.
    PWNED_CHECK: "on",
    PWNED_API_BASE_URL: E2E_PWNED_API_BASE_URL,
    // V2-03 03-12c (C43, R-22): sign-in and the reset request render the Turnstile widget with Cloudflare's always-pass
    // test key. The browser never reaches Cloudflare: tests/e2e/fixtures.ts fulfils the widget script with
    // tests/e2e/support/turnstile-stub.js, and local GoTrue has CAPTCHA off, so the lane proves the token wiring.
    NEXT_PUBLIC_TURNSTILE_SITE_KEY: E2E_TURNSTILE_SITE_KEY,
    // V2-09e 09E-02 (R-20): every e2e session sends its real-user timings (`tests/e2e/observability/rum.spec.ts` reads them).
    NEXT_PUBLIC_RUM_SAMPLE_RATE: "1",
    // V2-05 05-07b (R-46): invite acceptance verifies the widget token server-side against the loopback fake
    // siteverify global setup starts (tests/e2e/support/turnstile-verify-server.ts), with Cloudflare's always-pass
    // test secret (built at run time).
    TURNSTILE_SECRET_KEY: TURNSTILE_PASS_SECRET_KEY,
    TURNSTILE_VERIFY_URL: E2E_TURNSTILE_VERIFY_URL,
    // V2-06 06-06 (R-21): a fixed deployment id for build and serve: Next writes it as `data-dpl-id` and
    // `/api/session-status` reports it, so they agree; tests/e2e/pwa/06-update.spec.ts changes the answer with page.route.
    NEXT_DEPLOYMENT_ID: E2E_DEPLOYMENT_ID,
    NODE_OPTIONS: `--require "${SERVER_NET_GUARD}" --require "${SERVER_AUTH_FAULTS}" --require "${SERVER_LATENCY}"`,
  } satisfies EnvMap);
  assertLocalAppServerEnv(env);
  return env;
}

/** Hash of every `NEXT_PUBLIC_*` value: those are inlined into the client bundle at build time. */
export function publicEnvHash(env: EnvMap): string {
  const entries = Object.entries(env)
    .filter(([key]) => key.startsWith("NEXT_PUBLIC_"))
    .sort(([a], [b]) => a.localeCompare(b));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export interface BuildStamp {
  buildId: string;
  publicEnvHash: string;
  builtAt: string;
}

/** Why a stamp does not authorise serving the current `.next/` (empty = it does). */
export function stampProblems(stamp: BuildStamp | null, buildId: string | null, env: EnvMap): string[] {
  if (!stamp) return ["no e2e build stamp: run `npm run e2e:build` (the e2e lane serves only output it built)"];
  if (!buildId) return [".next/BUILD_ID is missing: run `npm run e2e:build`"];
  const problems: string[] = [];
  if (stamp.buildId !== buildId) {
    problems.push(".next/ was rebuilt after the e2e build (BUILD_ID differs from the stamp): run `npm run e2e:build`");
  }
  if (stamp.publicEnvHash !== publicEnvHash(env)) {
    problems.push("the public env differs from the one the e2e build inlined: run `npm run e2e:build`");
  }
  return problems;
}
