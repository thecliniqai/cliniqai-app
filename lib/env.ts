/**
 * Environment schema (V2-03 03-01: P1-15, I-07, K-6, AI-06 L1, rulings R-11, R-K, R-16, R-32).
 *
 * One list of every environment name the app reads, with its shape and the rules of each deployment tier. `APP_ENV`
 * names the tier (development | test | e2e | ci | staging | production); it is required whenever
 * `NODE_ENV=production` and is never inferred from `VERCEL_ENV` (a staging project can be a Vercel "production"
 * deployment). Staging and production are fail-closed: no offline provider, no loopback or demo Supabase, no stale
 * names. ci, e2e and test run `NODE_ENV=production` builds (ci, e2e) with offline providers but loopback URLs only.
 *
 * - `parseEnv(source)` returns the typed {@link Env} or throws {@link EnvConfigError}, whose message lists
 *   `KEY: rule` pairs and never a value.
 * - `assertDeployEnv(source)` is the boot check: `next.config.ts` (next build / start / dev) and `instrumentation.ts`
 *   (`register()`, once per server instance) call it.
 * - Server code reads `serverEnv()` from `lib/env-server.ts` (`import "server-only"`). Browser code reads
 *   {@link publicEnv}, whose getters are explicit `process.env.NEXT_PUBLIC_*` reads so Next inlines them.
 * - `ENV_DOCS` drives `.env.example` (`node scripts/ci/env-example.mjs`; `--check` in CI `static`).
 *
 * `next.config.ts` imports this file, so it uses relative imports only (no `@/` alias) and reads no environment at
 * import time.
 */
import { z } from "zod";

export const APP_ENVS = ["development", "test", "e2e", "ci", "staging", "production"] as const;
export type AppEnv = (typeof APP_ENVS)[number];
/**
 * Environments plan C1 (PO decision D1, 2026-12-21): `APP_ENV=demo` is accepted as input and runs with the `staging`
 * tier's fail-closed rules (the parsed `APP_ENV` is `staging`, so observability rows, whose database CHECK lists only
 * {@link APP_ENVS}, and every tier list stay unchanged), plus {@link demoIssues}: no real messaging, no email, no
 * live-provider credential, noindex on, and only `main` deploys. Kept deliberately small (PO: "only if small").
 */
export const DEMO_APP_ENV = "demo";
export const APP_ENV_INPUTS = [...APP_ENVS, DEMO_APP_ENV] as const;

/** Tiers a real deployment runs in: every fail-closed rule applies. */
export const DEPLOY_TIERS: readonly AppEnv[] = ["staging", "production"];
/** Tiers whose Supabase and app URLs must be loopback (the local stack). */
export const LOOPBACK_TIERS: readonly AppEnv[] = ["test", "e2e", "ci"];
/** Tiers with offline defaults (`MESSAGING_PROVIDER=dev`, `NEXT_PUBLIC_APP_URL=http://localhost:3000`). */
export const DEFAULTED_TIERS: readonly AppEnv[] = ["development", "test"];

/** V2-04 04-03a (R-9): `sink` runs the real queue and runner but sends nothing (staging, e2e); refused in production. */
export const MESSAGING_PROVIDERS = ["dev", "disabled", "sink", "msg91", "twilio", "gupshup"] as const;
export type MessagingProviderName = (typeof MESSAGING_PROVIDERS)[number];
/**
 * V2-12B 12B-01 (AI_STRATEGY §3.2, D-7 of AI §10): the one AI provider of v2.0, Vertex AI on the India regional endpoint only. The location is a
 * literal: any other value is refused in every tier (data residency, AI §3.1).
 */
export const AI_PROVIDERS = ["vertex"] as const;
export type AiProviderId = (typeof AI_PROVIDERS)[number];
export const AI_VERTEX_LOCATION = "asia-south1";
/** A GCP project id (6-30 characters, lower case, digits and hyphens, starting with a letter). */
export const GCP_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** An exact model id (no alias such as "latest"): letters, digits, dots, hyphens, an optional @version. */
export const AI_MODEL_ID_PATTERN = /^gemini-[a-z0-9.-]{1,48}(?:@[0-9]{3})?$/;
/** Tiers whose AI_VERTEX_BASE_URL may point at a loopback Vertex stub (the e2e and test lanes; never staging or production). */
export const AI_STUB_TIERS: readonly AppEnv[] = ["development", "test", "e2e", "ci"];
/**
 * 03-11b (AUTH-03, PO-A3): who delivers auth email. `mailpit` is the local catcher; `disabled` sends nothing.
 * 04-00b (PO decision 2026-11-13): `resend` until go-live, SES after it.
 */
export const EMAIL_PROVIDERS = ["mailpit", "ses", "resend", "disabled"] as const;
export type EmailProviderName = (typeof EMAIL_PROVIDERS)[number];
/** Tiers that may use the local Mailpit sender (never staging or production). */
export const MAILPIT_TIERS: readonly AppEnv[] = ["development", "test", "e2e", "ci"];
/** 04-00b: the providers that deliver real mail (what `/api/ready` reports as `configured`; production must use one). */
export const REAL_EMAIL_PROVIDERS: readonly EmailProviderName[] = ["ses", "resend"];
/**
 * V2-13b 13B-01 (D-1, D-2): the billing provider. `fake` keeps subscriptions in the server process (local tiers, the e2e server,
 * the specs); production refuses it. Defaults to `fake` outside staging/production and to `razorpay` there.
 */
export const BILLING_PROVIDERS = ["razorpay", "fake"] as const;
export type BillingProviderName = (typeof BILLING_PROVIDERS)[number];
/** Razorpay key ids: `rzp_test_` (test mode) or `rzp_live_`; production refuses a test key (SUB §10.1). */
export const RAZORPAY_KEY_ID_PATTERN = /^rzp_(test|live)_[A-Za-z0-9]{6,40}$/;
export const RAZORPAY_TEST_KEY_PREFIX = "rzp_test_";
/** A Razorpay webhook secret is chosen in the Dashboard; staging/production need at least this many characters. */
export const MIN_RAZORPAY_WEBHOOK_SECRET_LENGTH = 16;
/**
 * V2-13b 13B-01 (D-3, SUB §11): the tiers whose billing clock honours `TEST_NOW` (and the Fake's control route). Builds for any
 * other tier compile the override out (`CLINICOS_TEST_CLOCK=off`, next.config.ts).
 */
export const TEST_CLOCK_TIERS: readonly AppEnv[] = ["development", "test", "e2e", "ci"];

/** 03-12a (FT-05): breached-password check switch, and the tiers that may point it at another range API. */
export const PWNED_CHECK_VALUES = ["on", "off"] as const;
export type PwnedCheck = (typeof PWNED_CHECK_VALUES)[number];
export const PWNED_API_PUBLIC_BASE_URL = "https://api.pwnedpasswords.com";
export const PWNED_OVERRIDE_TIERS: readonly AppEnv[] = ["development", "test", "e2e"];
/**
 * 03-12c (C43, R-17, R-22): Cloudflare Turnstile site key on sign-in and the reset request. Cloudflare's documented
 * test site keys (developers.cloudflare.com/turnstile/troubleshooting/testing/) are the only values local tiers may
 * use; production needs a real key. The secret key lives in Supabase Auth (CAPTCHA settings), never in the app.
 */
export const TURNSTILE_TEST_SITE_KEYS = [
  "1x00000000000000000000AA", // visible, always passes (the e2e lane's key)
  "2x00000000000000000000AB", // visible, always blocks
  "1x00000000000000000000BB", // invisible, always passes
  "2x00000000000000000000BB", // invisible, always blocks
  "3x00000000000000000000FF", // visible, forces an interactive challenge
] as const;
export const TURNSTILE_SITE_KEY_PATTERN = /^[0-9]x[A-Za-z0-9_-]{16,64}$/;
/** Tiers where only a Cloudflare test site key may be set (no real Cloudflare widget from a local or test lane). */
export const TURNSTILE_TEST_KEY_TIERS: readonly AppEnv[] = ["development", "test", "e2e", "ci"];
/**
 * V2-05 05-07b (R-46): the server-side Turnstile check of invite acceptance (`lib/auth/turnstile.ts`). The verify URL
 * is fixed; test and e2e may point it at a loopback fake (`TURNSTILE_VERIFY_URL`, the PWNED_API_BASE_URL pattern).
 */
export const TURNSTILE_VERIFY_PUBLIC_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_VERIFY_OVERRIDE_TIERS: readonly AppEnv[] = ["test", "e2e"];
/** A Turnstile secret key: `<digit>x<16-80 characters>` (Cloudflare's format; the test keys are the same shape). */
export const TURNSTILE_SECRET_KEY_PATTERN = /^[0-9]x[A-Za-z0-9_-]{16,80}$/;
/**
 * Cloudflare's documented Turnstile test SECRET keys (always passes, always fails, "token already spent"). Built at run
 * time, never written out as literals (gitleaks rule); only local tiers may set one, staging and production never.
 */
export function turnstileTestSecretKeys(): readonly string[] {
  return ["1", "2", "3"].map((d) => `${d}x${"0".repeat(31)}AA`);
}
export function isTurnstileTestSecret(value: string | undefined): boolean {
  return value !== undefined && turnstileTestSecretKeys().includes(value);
}

/** PO-A3: SES runs in Mumbai only. A constant, not an env name: Vercel reserves `AWS_REGION` (and sets it per function). */
export const SES_REGION = "ap-south-1";

export const DEFAULT_LOCAL_APP_URL = "http://localhost:3000";
/** JWT issuer of the keys every `npx supabase start` stack uses; never valid in staging or production. */
export const LOCAL_DEMO_KEY_ISSUER = "supabase-demo";
/**
 * 03-13 H-ENV (R-K): Supabase's key prefixes. New projects issue only these; the legacy keys are JWTs whose `role` is
 * `anon` (publishable) or `service_role` (secret). The publishable key is inlined into every page; the secret key
 * bypasses RLS, so a key in the other's variable is refused in every tier.
 */
export const PUBLISHABLE_KEY_PREFIX = "sb_publishable_";
export const SECRET_KEY_PREFIX = "sb_secret_";
/**
 * 03-13 M-PREVIEW: the only Vercel environment a deploy tier may run in. A preview (any pushed branch) or a
 * development deployment never runs with staging or production secrets; off Vercel `VERCEL_ENV` is unset.
 */
export const DEPLOY_VERCEL_ENV = "production";
/**
 * 03-13 M-PREVIEW: the only branches staging deploys from (the Vercel staging project's production branch, PO E4). PO
 * 2026-12-25: staging moves to `main`; `feature/v2` is accepted only until that branch is deleted, then remove it here.
 */
export const STAGING_GIT_BRANCHES: readonly string[] = ["main", "feature/v2"];
/**
 * Environments plan C2 + PO decision 2026-12-21: `main` is the production branch; production and demo deploy only from
 * it (Vercel production branch `main`, each started by hand after the PO-approved migration).
 */
export const PRODUCTION_GIT_BRANCH = "main";
export const DEMO_GIT_BRANCH = "main";
/** C1: messaging providers a demo deployment may use (nothing leaves the app). */
export const DEMO_MESSAGING_PROVIDERS: readonly string[] = ["sink", "disabled"];
/** C1: a demo deployment carries no credential of a real messaging or email provider (refused by name prefix). */
export const DEMO_REFUSED_PREFIXES = ["MSG91_", "TWILIO_", "GUPSHUP_", "RESEND_", "SES_"] as const;
export const MIN_CRON_SECRET_LENGTH = 32;
/**
 * V2-04 04-02 (R-17, R-18, RL-23): the bearer pg_cron sends to `/api/jobs/run` (the same value sits in Supabase Vault as
 * `jobs_runner_secret`). At least 32 printable ASCII characters without spaces (`ops.kick_job_runner()` refuses anything
 * else, so both halves accept the same values); 64 hex characters from `openssl rand -hex 32` in practice.
 */
export const MIN_JOBS_RUNNER_SECRET_LENGTH = 32;
export const JOBS_RUNNER_SECRET_PATTERN = /^[!-~]{32,512}$/;
/** 03-09b: the error-sink ingest key (its SHA-256 is the vault secret `ops_error_ingest_key_sha256`). */
export const MIN_ERROR_INGEST_KEY_LENGTH = 32;
/**
 * V2-09d (request speed): the HMAC-SHA256 key of the signed session-context cookie (`lib/auth/context-cookie.ts`). At
 * least 32 characters (64 hex characters from `openssl rand -hex 32` in practice). Unset: no context cookie, every
 * request resolves the clinic context from the database (deduplicated per request).
 */
export const MIN_SESSION_CONTEXT_SECRET_LENGTH = 32;
/**
 * V2-12A 12A-06a (M-2): the HMAC-SHA256 key that turns a client address into the opaque rate-limit key of the `ip` policies
 * (`lib/rate-limit/limit.ts`), so no address reaches the database. At least 32 characters; required in staging/production.
 */
export const MIN_RATE_LIMIT_KEY_SECRET_LENGTH = 32;
/**
 * 03-11b: the Send Email hook secret as Supabase shows it, `v1,whsec_<base64>`. The decoded key must be at least 24
 * bytes (the Standard Webhooks secret range is 24 to 64 bytes); the Supabase CLI itself refuses a shorter string.
 */
export const SEND_EMAIL_HOOK_SECRET_PATTERN = /^v1,whsec_[A-Za-z0-9+/]+={0,2}$/;
export const MIN_SEND_EMAIL_HOOK_KEY_BYTES = 24;
/** 03-11b (R-31): long-term access key id of the least-privilege SES IAM user. */
export const SES_ACCESS_KEY_ID_PATTERN = /^AKIA[A-Z0-9]{16}$/;
/**
 * 04-00b: a Resend API key (`re_` and the key body). Lenient on the body (Resend does not document its length), strict
 * on the prefix and the character set, so a pasted label, a URL or a key of another service is refused at boot.
 */
export const RESEND_API_KEY_PATTERN = /^re_[A-Za-z0-9_-]{16,200}$/;

/** Names that must not be set in staging or production (stale hosted config fails loudly), with what replaced them. */
export const RETIRED_NAMES: Readonly<Record<string, string>> = {
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "renamed to NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY (R-K)",
  SUPABASE_SERVICE_ROLE_KEY: "renamed to SUPABASE_SECRET_KEY (R-K)",
  MESSAGING_WEBHOOK_SECRET: "the messaging webhook secret is MSG91_WEBHOOK_SECRET (R-32)",
  STORAGE_PROVIDER: "removed: Supabase Storage is the only provider (P1-43)",
  R2_ACCOUNT_ID: "removed with the R2 provider (P1-43)",
  R2_ACCESS_KEY_ID: "removed with the R2 provider (P1-43)",
  R2_SECRET_ACCESS_KEY: "removed with the R2 provider (P1-43)",
  R2_BUCKET_NAME: "removed with the R2 provider (P1-43)",
  AI_API_KEY: "removed with the multi-provider AI client: Vertex uses GOOGLE_VERTEX_CREDENTIALS (12B-01)",
  AI_MODEL_NAME: "renamed to AI_MODEL_ID (12B-01)",
  AI_BASE_URL: "removed: the Vertex host is fixed to asia-south1 (12B-01)",
  GOOGLE_VERTEX_API_KEY: "refused: Vertex express mode (API key, global endpoint) is not used; the service account is GOOGLE_VERTEX_CREDENTIALS (12B-01)",
};

/**
 * 04-00b: public names that would carry a server-only secret into every page (`next build` inlines `NEXT_PUBLIC_*`).
 * Refused in every tier, whatever their value.
 */
export const SERVER_ONLY_SECRET_PUBLIC_NAMES: Readonly<Record<string, string>> = {
  NEXT_PUBLIC_RESEND_API_KEY: "the Resend API key is server only (RESEND_API_KEY); a NEXT_PUBLIC_ name is inlined into every page",
};

/** The old name of a renamed key, so a missing new name can say where its value went. */
const RENAMED_FROM: Readonly<Record<string, string>> = {
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  SUPABASE_SECRET_KEY: "SUPABASE_SERVICE_ROLE_KEY",
  MSG91_WEBHOOK_SECRET: "MESSAGING_WEBHOOK_SECRET",
};

const text = z.string();
const flag = z.enum(["true", "false"]);

/**
 * V2-06 06-06 (PWA_STRATEGY §3.7, R-21): the deployment id. `NEXT_DEPLOYMENT_ID` (set by hand, e.g. the e2e lane) wins
 * over Vercel's `VERCEL_DEPLOYMENT_ID`. `next.config.ts` passes it to Next as `deploymentId` (Next then adds `?dpl=` to
 * static assets, sends `x-deployment-id` and writes `data-dpl-id` on `<html>`), and `deploymentInfo()` reports the same
 * value from `/api/session-status`, so an open page can tell that the server now runs another deployment.
 */
export const DEPLOYMENT_ID_NAMES = ["NEXT_DEPLOYMENT_ID", "VERCEL_DEPLOYMENT_ID"] as const;
export const DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DEPLOYMENT_ID_RULE = "must be 1 to 64 characters of A-Z, a-z, 0-9, _ or -";

/** The deployment id of `source` (`NEXT_DEPLOYMENT_ID`, else `VERCEL_DEPLOYMENT_ID`), or null when unset or ill-shaped. */
export function deploymentIdFrom(source: EnvSource): string | null {
  for (const name of DEPLOYMENT_ID_NAMES) {
    const value = source[name];
    if (present(value)) return DEPLOYMENT_ID_PATTERN.test(value) ? value : null;
  }
  return null;
}

/** Shapes only; tier rules are in {@link tierIssues}. Every blank value is treated as unset before parsing. */
const shapeSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).optional(),
  APP_ENV: z.enum(APP_ENV_INPUTS).optional(),
  NEXT_PUBLIC_SUPABASE_URL: text.url(),
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: text,
  SUPABASE_SECRET_KEY: text.optional(),
  NEXT_PUBLIC_APP_URL: text.url().optional(),
  API_V1_ENABLED: flag.optional(),
  CRON_SECRET: text.optional(),
  JOBS_RUNNER_SECRET: text.optional(),
  JOBS_RUNNER_SECRET_NEXT: text.optional(),
  JOBS_DRILL_ENABLED: flag.optional(),
  OPS_ALERT_EMAIL: text.email().optional(),
  MESSAGING_PROVIDER: z.enum(MESSAGING_PROVIDERS).optional(),
  MSG91_AUTH_KEY: text.optional(),
  MSG91_INTEGRATED_NUMBER: text.optional(),
  MSG91_SENDER_ID: text.optional(),
  MSG91_DLT_TE_ID: text.optional(),
  MSG91_WEBHOOK_SECRET: text.optional(),
  TWILIO_ACCOUNT_SID: text.optional(),
  TWILIO_AUTH_TOKEN: text.optional(),
  TWILIO_FROM_PHONE: text.optional(),
  TWILIO_WHATSAPP_FROM: text.optional(),
  GUPSHUP_API_KEY: text.optional(),
  GUPSHUP_APP_NAME: text.optional(),
  GUPSHUP_SRC_PHONE: text.optional(),
  AI_ENABLED: flag.optional(),
  AI_PROVIDER: z.enum([...AI_PROVIDERS, "mock"]).optional(),
  GOOGLE_VERTEX_PROJECT: text.regex(GCP_PROJECT_PATTERN).optional(),
  GOOGLE_VERTEX_LOCATION: z.literal(AI_VERTEX_LOCATION).optional(),
  AI_MODEL_ID: text.regex(AI_MODEL_ID_PATTERN).optional(),
  GOOGLE_VERTEX_CREDENTIALS: text.optional(),
  AI_VERTEX_BASE_URL: text.url().optional(),
  ERROR_INGEST_KEY: text.optional(),
  SESSION_CONTEXT_SECRET: text.optional(),
  RATE_LIMIT_KEY_SECRET: text.optional(),
  DIAG_ERROR_ROUTE_ENABLED: flag.optional(),
  SITE_NOINDEX: flag.optional(),
  BILLING_PROVIDER: z.enum(BILLING_PROVIDERS).optional(),
  RAZORPAY_KEY_ID: text.optional(),
  RAZORPAY_KEY_SECRET: text.optional(),
  RAZORPAY_WEBHOOK_SECRET: text.optional(),
  TEST_NOW: text.optional(),
  EMAIL_PROVIDER: z.enum(EMAIL_PROVIDERS).optional(),
  EMAIL_FROM: text.email().optional(),
  MAILPIT_API_URL: text.url().optional(),
  SES_ACCESS_KEY_ID: text.optional(),
  SES_SECRET_ACCESS_KEY: text.optional(),
  RESEND_API_KEY: text.optional(),
  SEND_EMAIL_HOOK_SECRET: text.optional(),
  PWNED_CHECK: z.enum(PWNED_CHECK_VALUES).optional(),
  PWNED_API_BASE_URL: text.url().optional(),
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: text.optional(),
  NEXT_PUBLIC_RUM_SAMPLE_RATE: text.optional(),
  TURNSTILE_SECRET_KEY: text.optional(),
  TURNSTILE_VERIFY_URL: text.url().optional(),
  VERCEL_REGION: text.optional(),
  VERCEL_GIT_COMMIT_SHA: text.optional(),
  VERCEL_ENV: text.optional(),
  VERCEL_GIT_COMMIT_REF: text.optional(),
  NEXT_DEPLOYMENT_ID: text.optional(),
  VERCEL_DEPLOYMENT_ID: text.optional(),
});

type Shape = z.infer<typeof shapeSchema>;
export type EnvName = keyof Shape;

/** Every name the schema reads (the retired names are read only to refuse them). */
export const ENV_NAMES = Object.keys(shapeSchema.shape) as EnvName[];
export const ENV_SOURCE_NAMES: readonly string[] = [
  ...ENV_NAMES,
  ...Object.keys(RETIRED_NAMES),
  ...Object.keys(SERVER_ONLY_SECRET_PUBLIC_NAMES),
];

/**
 * 04-00 (review A L-1, R-47): credential-shaped names (`*_SECRET`, `*_SECRET_KEY`, `*_KEY`, `*_TOKEN`, `*_PASSWORD`;
 * never `NEXT_PUBLIC_*`, which are public by definition). A copy-paste that carries a space or a newline yields a
 * secret that boots but never matches its other half, so a leading or trailing whitespace is refused in every tier.
 */
export function isSecretEnvName(name: string): boolean {
  // 04-02: a rotation slot (`<NAME>_NEXT`, e.g. JOBS_RUNNER_SECRET_NEXT) is as secret as the name it rotates.
  return !name.startsWith("NEXT_PUBLIC_") && /(?:_SECRET|_KEY|_TOKEN|_PASSWORD|_CREDENTIALS)(?:_NEXT)?$/.test(name);
}
export const SECRET_ENV_NAMES: readonly EnvName[] = ENV_NAMES.filter(isSecretEnvName);

/** The parsed environment: tier resolved, defaults applied, flags as booleans. */
export interface Env {
  NODE_ENV: "development" | "test" | "production";
  APP_ENV: AppEnv;
  NEXT_PUBLIC_SUPABASE_URL: string;
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: string;
  SUPABASE_SECRET_KEY?: string;
  NEXT_PUBLIC_APP_URL: string;
  API_V1_ENABLED: boolean;
  CRON_SECRET?: string;
  /** 04-02: the `/api/jobs/run` bearer; required in staging/production. Unset = every runner call is refused. */
  JOBS_RUNNER_SECRET?: string;
  /** 04-02: the rotation slot, accepted next to {@link Env.JOBS_RUNNER_SECRET} while Vault moves to it. */
  JOBS_RUNNER_SECRET_NEXT?: string;
  /** 04-02 (R-32): drill job kinds run only when true; refused in production. Defaults to false. */
  JOBS_DRILL_ENABLED: boolean;
  /**
   * 04-04 (R-1): where the `alert.notify` job emails ops alerts (through `getEmailSender()`). Required in production;
   * optional elsewhere (unset = alerts stay in `ops.alerts` and the ops report, the notify job dead-letters).
   */
  OPS_ALERT_EMAIL?: string;
  MESSAGING_PROVIDER: MessagingProviderName;
  MSG91_AUTH_KEY?: string;
  MSG91_INTEGRATED_NUMBER?: string;
  MSG91_SENDER_ID?: string;
  MSG91_DLT_TE_ID?: string;
  MSG91_WEBHOOK_SECRET?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM_PHONE?: string;
  TWILIO_WHATSAPP_FROM?: string;
  GUPSHUP_API_KEY?: string;
  GUPSHUP_APP_NAME?: string;
  GUPSHUP_SRC_PHONE?: string;
  AI_ENABLED: boolean;
  /** `mock` is only the offline marker of the Vitest lane (refused in staging and production; never a provider). */
  AI_PROVIDER?: AiProviderId | "mock";
  GOOGLE_VERTEX_PROJECT?: string;
  GOOGLE_VERTEX_LOCATION?: typeof AI_VERTEX_LOCATION;
  AI_MODEL_ID?: string;
  /** Base64 of a service-account key JSON (roles/aiplatform.user only; Vercel Sensitive). Server only. */
  GOOGLE_VERTEX_CREDENTIALS?: string;
  /** A loopback Vertex stub for the e2e and test lanes only (refused in staging and production). */
  AI_VERTEX_BASE_URL?: string;
  ERROR_INGEST_KEY?: string;
  /** V2-09d: key of the signed session-context cookie; unset = no cookie (context from the database every request). */
  SESSION_CONTEXT_SECRET?: string;
  /** 12A-06a (M-2): HMAC key of the `ip` rate-limit keys; required in staging/production (a local fallback key elsewhere). */
  RATE_LIMIT_KEY_SECRET?: string;
  DIAG_ERROR_ROUTE_ENABLED: boolean;
  /** CLQ-20: keep this deployment out of search engines (X-Robots-Tag on every response, robots.txt disallow-all). */
  SITE_NOINDEX: boolean;
  /** 13B-01 (D-2): `fake` outside staging/production by default, `razorpay` there; production refuses `fake`. */
  BILLING_PROVIDER: BillingProviderName;
  /** 13B-01: Razorpay key id (`rzp_test_` / `rzp_live_`); production refuses a test key. Server only. */
  RAZORPAY_KEY_ID?: string;
  /** 13B-01: Razorpay key secret (Basic auth, checkout signature). Server only. */
  RAZORPAY_KEY_SECRET?: string;
  /** 13B-01: the webhook secret (HMAC-SHA256 of the raw body). Unset: every webhook is refused. Server only. */
  RAZORPAY_WEBHOOK_SECRET?: string;
  /** 13B-01 (D-3): the billing clock override (ISO time), honoured only in TEST_CLOCK_TIERS; refused in staging/production. */
  TEST_NOW?: string;
  /** Defaults to `disabled` outside staging and production; required there. */
  EMAIL_PROVIDER: EmailProviderName;
  EMAIL_FROM?: string;
  MAILPIT_API_URL?: string;
  SES_ACCESS_KEY_ID?: string;
  SES_SECRET_ACCESS_KEY?: string;
  /** 04-00b: server only; required when `EMAIL_PROVIDER=resend`. */
  RESEND_API_KEY?: string;
  SEND_EMAIL_HOOK_SECRET?: string;
  /** Defaults to `off`; required `on` in production (FT-05, R-17). */
  PWNED_CHECK: PwnedCheck;
  /** Defaults to the public API; another value only in development/test/e2e (loopback in test/e2e). */
  PWNED_API_BASE_URL: string;
  /** Unset = no widget (local default). Required, and not a test key, in production (03-12c). */
  NEXT_PUBLIC_TURNSTILE_SITE_KEY?: string;
  /** 09E-02 (R-20): the share of sessions that send real-user timings, a number from 0 to 1; unset = 1 (every session). */
  NEXT_PUBLIC_RUM_SAMPLE_RATE?: string;
  /** 05-07b (R-46): server only. Required in production; optional in staging (unset: invite acceptance refuses). */
  TURNSTILE_SECRET_KEY?: string;
  /** Defaults to Cloudflare's siteverify; another value only in test/e2e, and only a loopback URL. */
  TURNSTILE_VERIFY_URL: string;
  VERCEL_REGION?: string;
  VERCEL_GIT_COMMIT_SHA?: string;
  /** Set by Vercel (production | preview | development); a deploy tier requires `production` when it is set. */
  VERCEL_ENV?: string;
  /** Set by Vercel (the deployed branch); staging requires `main` or `feature/v2` when it is set. */
  VERCEL_GIT_COMMIT_REF?: string;
  /** V2-06 06-06 (R-21): the deployment id Next stamps on the build (`deploymentId`); wins over VERCEL_DEPLOYMENT_ID. */
  NEXT_DEPLOYMENT_ID?: string;
  /** Set by Vercel: this deployment's id (`dpl_…`); the deployment id when NEXT_DEPLOYMENT_ID is unset. */
  VERCEL_DEPLOYMENT_ID?: string;
}

export type EnvSource = Record<string, string | undefined>;

/** Thrown when the environment is invalid. `issues` are `KEY: rule` strings; no value is ever included. */
export class EnvConfigError extends Error {
  // A plain field, not a parameter property: `scripts/ci/env-example.mjs` loads this file with Node's type stripping.
  readonly issues: string[];

  constructor(issues: string[], tier: string) {
    super(`Environment configuration error (tier ${tier}):\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "EnvConfigError";
    this.issues = issues;
  }
}

/** Value-free messages for shape errors (zod's defaults can quote the received value). */
const shapeErrorMap: z.core.$ZodErrorMap = (issue) => {
  switch (issue.code) {
    case "invalid_type":
      return { message: issue.input === undefined ? "required" : "must be a string" };
    case "invalid_value":
      return { message: `must be one of ${issue.values.map(String).join(" | ")}` };
    case "invalid_format":
      return { message: issue.format === "email" ? "must be an email address" : "must be a valid URL" };
    default:
      return { message: "invalid" };
  }
};

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/** IPv4 `127.0.0.0/8` in the WHATWG-canonical dotted form (`127.1`, `0x7f.1` and `2130706433` all arrive as this). */
const IPV4_LOOPBACK = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
/**
 * IPv6 as the WHATWG parser serialises it (bracketed, compressed, lower case): `::1`, the unspecified `::`, the
 * IPv4-mapped loopback range `::ffff:7f00:0/104` (`[::ffff:127.0.0.1]` arrives as `[::ffff:7f00:1]`) and `::ffff:0:0`.
 */
const IPV6_LOOPBACK = /^\[(?:::1|::|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}|::ffff:0:0)\]$/;

/**
 * 04-00 (review A L-2, R-47): a host that reaches this machine. Classified on the canonical hostname of `new URL()`,
 * so odd spellings are folded first; `localhost` and its subdomains count with or without the trailing root dot.
 * Isomorphic on purpose (this module is bundled for the browser): no `node:net`, no `lib/webhooks/ssrf.ts`.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (IPV4_LOOPBACK.test(host) || host === "0.0.0.0" || IPV6_LOOPBACK.test(host)) return true;
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  return name === "localhost" || name.endsWith(".localhost");
}

export function isLoopbackUrl(url: string): boolean {
  const host = hostOf(url);
  return host !== null && isLoopbackHost(host);
}

/**
 * 04-00 (review A L-2): a bare origin, `scheme://host[:port]` with at most a `/` path: no credentials, path, query or
 * fragment (a lone `?` or `#` counts too, since `href` keeps it).
 */
export function isBareOrigin(url: string): boolean {
  try {
    const u = new URL(url);
    return u.username === "" && u.password === "" && u.href === `${u.origin}/`;
  } catch {
    return false;
  }
}

/**
 * 12B-01 (D-2): the base64 of a Google service-account key JSON. Checks the shape only (never logs or returns any part of it): type
 * `service_account`, a project id, a client e-mail and a PEM private key.
 */
export function isServiceAccountKey(value: string): boolean {
  try {
    const json = JSON.parse(atob(value.trim())) as Record<string, unknown>;
    return (
      json.type === "service_account" &&
      typeof json.project_id === "string" &&
      typeof json.client_email === "string" &&
      typeof json.private_key === "string" &&
      json.private_key.includes("PRIVATE KEY")
    );
  } catch {
    return false;
  }
}

function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** The decoded payload of a JWT-shaped key (`header.payload.signature`), or null when it is not one. */
function jwtPayload(key: string): Record<string, unknown> | null {
  const parts = key.trim().split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    // `atob` (not Buffer): this module is also bundled for the browser.
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload: unknown = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")));
    return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** True for a JWT issued by the local Supabase stack (`supabase-demo`). */
function isLocalDemoKey(key: string): boolean {
  return jwtPayload(key)?.iss === LOCAL_DEMO_KEY_ISSUER;
}

/**
 * What a Supabase key is, from its prefix or its decoded JWT `role` (03-13 H-ENV). `opaque` = neither (a local
 * placeholder, or something that is not a Supabase key at all).
 */
type SupabaseKeyKind = "publishable" | "secret" | "anon-jwt" | "service-role-jwt" | "other-jwt" | "opaque";

function supabaseKeyKind(key: string): SupabaseKeyKind {
  const lower = key.trim().toLowerCase();
  if (lower.startsWith(PUBLISHABLE_KEY_PREFIX)) return "publishable";
  if (lower.startsWith(SECRET_KEY_PREFIX)) return "secret";
  const payload = jwtPayload(key);
  if (!payload) return "opaque";
  if (payload.role === "anon") return "anon-jwt";
  if (payload.role === "service_role") return "service-role-jwt";
  return "other-jwt";
}

/** 04-00 (review A L-1, R-47): a value that is empty after `trim()` counts as unset (a pasted blank is not a secret). */
function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/** The decoded key of a `v1,whsec_<base64>` hook secret, or null when the shape is wrong. */
function hookSecretKey(secret: string): string | null {
  if (!SEND_EMAIL_HOOK_SECRET_PATTERN.test(secret)) return null;
  try {
    // `atob` (not Buffer): this module is also bundled for the browser.
    return atob(secret.slice("v1,whsec_".length));
  } catch {
    return null;
  }
}

/**
 * Blank values (empty after `trim()`, 04-00 L-1) count as unset; every other value is kept exactly as given, so a padded
 * secret is refused by name (below) rather than silently trimmed. Only the schema's own names (and the retired names)
 * are read.
 */
function normalise(source: EnvSource): EnvSource {
  const out: EnvSource = {};
  for (const name of ENV_SOURCE_NAMES) {
    const value = source[name];
    out[name] = present(value) ? value : undefined;
  }
  return out;
}

/**
 * The tier, or an issue: explicit `APP_ENV` wins; with `NODE_ENV=production` it is required. C1: `APP_ENV=demo` resolves
 * to the `staging` tier with `demo: true` (the demo rules of {@link demoIssues} apply on top).
 */
function resolveTier(raw: EnvSource): { tier: AppEnv | null; demo: boolean; issue?: string } {
  const appEnv = raw.APP_ENV;
  if (appEnv === DEMO_APP_ENV) return { tier: "staging", demo: true };
  if (appEnv !== undefined) {
    return (APP_ENVS as readonly string[]).includes(appEnv) ? { tier: appEnv as AppEnv, demo: false } : { tier: null, demo: false };
  }
  if (raw.NODE_ENV === "production") {
    return { tier: null, demo: false, issue: "APP_ENV: required when NODE_ENV=production (development | test | e2e | ci | staging | demo | production)" };
  }
  return { tier: raw.NODE_ENV === "test" ? "test" : "development", demo: false };
}

/**
 * C1 (D1): the demo deployment's own rules, on top of the staging tier. Demo shows synthetic clinics to doctors and
 * must never reach a real person: messaging only `sink`/`disabled`, email `disabled`, no credential of a real messaging
 * or email provider at all (so a later provider switch cannot find one), noindex on, and only `main` deploys. Billing
 * keeps the staging rules (Razorpay test-mode keys only; `fake` stays refused in every deploy tier, 13B-08a).
 */
function demoIssues(raw: EnvSource): string[] {
  const issues: string[] = [];
  const add = (key: string, rule: string) => issues.push(`${key}: ${rule}`);
  if (present(raw.MESSAGING_PROVIDER) && !DEMO_MESSAGING_PROVIDERS.includes(raw.MESSAGING_PROVIDER)) {
    add("MESSAGING_PROVIDER", "must be sink or disabled when APP_ENV=demo (demo never sends WhatsApp or SMS)");
  }
  if (present(raw.EMAIL_PROVIDER) && raw.EMAIL_PROVIDER !== "disabled") {
    add("EMAIL_PROVIDER", "must be disabled when APP_ENV=demo (demo never sends email)");
  }
  for (const name of ENV_SOURCE_NAMES) {
    if (DEMO_REFUSED_PREFIXES.some((prefix) => name.startsWith(prefix)) && present(raw[name])) {
      add(name, "must not be set when APP_ENV=demo (no real messaging or email provider credential on demo)");
    }
  }
  if (raw.SITE_NOINDEX !== "true") add("SITE_NOINDEX", "must be true when APP_ENV=demo (the demo is never indexed)");
  if (present(raw.VERCEL_GIT_COMMIT_REF) && raw.VERCEL_GIT_COMMIT_REF !== DEMO_GIT_BRANCH) {
    add("VERCEL_GIT_COMMIT_REF", `must be ${DEMO_GIT_BRANCH} when APP_ENV=demo (demo deploys only that branch)`);
  }
  return issues;
}

/** Every tier rule that `raw` breaks, as `KEY: rule`. `tier` is already resolved. */
function tierIssues(raw: EnvSource, tier: AppEnv): string[] {
  const issues: string[] = [];
  const add = (key: string, rule: string) => issues.push(`${key}: ${rule}`);
  const deploy = DEPLOY_TIERS.includes(tier);
  const nodeProduction = raw.NODE_ENV === "production";

  // 04-00 (review A L-1): a padded secret is refused by name in every tier; the value is never echoed.
  for (const name of SECRET_ENV_NAMES) {
    const value = raw[name];
    if (present(value) && value !== value.trim()) add(name, "must not have leading or trailing whitespace");
  }

  // A production build can claim only a build/deploy tier; `development`/`test` would switch the fail-closed rules off.
  if (nodeProduction && (tier === "development" || tier === "test")) {
    add("APP_ENV", "must be e2e, ci, staging or production when NODE_ENV=production");
  }

  // Renamed keys: say where the value went when only the old name is set.
  for (const [current, old] of Object.entries(RENAMED_FROM)) {
    if (!present(raw[current]) && present(raw[old]) && !deploy) add(current, `required (renamed from ${old})`);
  }

  const supabaseUrl = raw.NEXT_PUBLIC_SUPABASE_URL;
  const appUrl = raw.NEXT_PUBLIC_APP_URL ?? (DEFAULTED_TIERS.includes(tier) ? DEFAULT_LOCAL_APP_URL : undefined);
  if (!present(raw.NEXT_PUBLIC_APP_URL) && !DEFAULTED_TIERS.includes(tier)) add("NEXT_PUBLIC_APP_URL", "required");

  const messaging = raw.MESSAGING_PROVIDER ?? (DEFAULTED_TIERS.includes(tier) ? "dev" : undefined);
  if (!present(raw.MESSAGING_PROVIDER) && !DEFAULTED_TIERS.includes(tier)) add("MESSAGING_PROVIDER", "required");

  // A chosen messaging provider needs its credentials in every tier (no silent fallback to the dev logger).
  if (messaging === "msg91" && !present(raw.MSG91_AUTH_KEY)) add("MSG91_AUTH_KEY", "required when MESSAGING_PROVIDER=msg91");
  if (messaging === "twilio") {
    for (const key of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_PHONE"]) {
      if (!present(raw[key])) add(key, "required when MESSAGING_PROVIDER=twilio");
    }
  }
  if (messaging === "gupshup") {
    for (const key of ["GUPSHUP_API_KEY", "GUPSHUP_APP_NAME", "GUPSHUP_SRC_PHONE"]) {
      if (!present(raw[key])) add(key, "required when MESSAGING_PROVIDER=gupshup");
    }
  }

  // V2-12A 12A-05 (C-3): API_V1_ENABLED may be true in production and staging (P1-37 done: no service role, per-key scopes, and each
  // clinic's own switch); it stays false by default.

  // AI-06 L1 / AI_STRATEGY §4.6 failure mode (a), 12B-01: an enabled AI kill switch needs the complete Vertex configuration to build.
  if (raw.AI_ENABLED === "true" && (nodeProduction || deploy)) {
    if (raw.AI_PROVIDER !== "vertex") add("AI_PROVIDER", `required when AI_ENABLED=true (one of ${AI_PROVIDERS.join(" | ")})`);
    for (const key of ["GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION", "AI_MODEL_ID"]) {
      if (!present(raw[key])) add(key, "required when AI_ENABLED=true");
    }
    // A loopback stub (test lanes only) needs no key; everything else authenticates with the service account.
    if (!present(raw.AI_VERTEX_BASE_URL) && !present(raw.GOOGLE_VERTEX_CREDENTIALS)) {
      add("GOOGLE_VERTEX_CREDENTIALS", "required when AI_ENABLED=true");
    }
  }
  if (present(raw.GOOGLE_VERTEX_CREDENTIALS) && !isServiceAccountKey(raw.GOOGLE_VERTEX_CREDENTIALS)) {
    add("GOOGLE_VERTEX_CREDENTIALS", "must be the base64 of a service-account key JSON (type, project_id, client_email, private_key)");
  }
  if (present(raw.AI_VERTEX_BASE_URL)) {
    if (!AI_STUB_TIERS.includes(tier)) add("AI_VERTEX_BASE_URL", `must not be set in ${tier} (the Vertex host is fixed)`);
    else if (!isLoopbackUrl(raw.AI_VERTEX_BASE_URL)) add("AI_VERTEX_BASE_URL", "must be a loopback URL (a Vertex stub)");
  }

  // 03-09b (R-7, R-18): the error-sink key is long enough to resist guessing; production must report its errors; the
  // diagnostic error route never runs in production.
  if (present(raw.ERROR_INGEST_KEY) && raw.ERROR_INGEST_KEY.length < MIN_ERROR_INGEST_KEY_LENGTH) {
    add("ERROR_INGEST_KEY", `at least ${MIN_ERROR_INGEST_KEY_LENGTH} characters`);
  }
  if (tier === "production" && !present(raw.ERROR_INGEST_KEY)) add("ERROR_INGEST_KEY", "required in production");
  if (deploy && present(raw.ERROR_INGEST_KEY) && /not-real/i.test(raw.ERROR_INGEST_KEY)) {
    add("ERROR_INGEST_KEY", `must not be a local placeholder in ${tier}`);
  }
  // V2-09d: the session-context key is long enough to resist guessing; production runs with the cookie on; a deploy tier
  // never signs with a local placeholder.
  if (present(raw.SESSION_CONTEXT_SECRET) && raw.SESSION_CONTEXT_SECRET.length < MIN_SESSION_CONTEXT_SECRET_LENGTH) {
    add("SESSION_CONTEXT_SECRET", `at least ${MIN_SESSION_CONTEXT_SECRET_LENGTH} characters`);
  }
  if (tier === "production" && !present(raw.SESSION_CONTEXT_SECRET)) add("SESSION_CONTEXT_SECRET", "required in production");
  if (deploy && present(raw.SESSION_CONTEXT_SECRET) && /not-real/i.test(raw.SESSION_CONTEXT_SECRET)) {
    add("SESSION_CONTEXT_SECRET", `must not be a local placeholder in ${tier}`);
  }
  // 09D-01a (S-4): its own value, in every tier: never the value of another secret the schema knows (CRON_SECRET,
  // JOBS_RUNNER_SECRET, the hook and webhook secrets, the provider keys), whose leak or rotation is someone else's. Only
  // the other key's name is reported, never a value.
  if (present(raw.SESSION_CONTEXT_SECRET)) {
    const reused = SECRET_ENV_NAMES.filter((name) => name !== "SESSION_CONTEXT_SECRET" && raw[name] === raw.SESSION_CONTEXT_SECRET);
    for (const name of reused) add("SESSION_CONTEXT_SECRET", `must differ from ${name} (its own value)`);
  }
  // 12A-06a (M-2): the rate-limit address key: long enough, set in every deploy tier, never a placeholder, its own value.
  if (present(raw.RATE_LIMIT_KEY_SECRET) && raw.RATE_LIMIT_KEY_SECRET.length < MIN_RATE_LIMIT_KEY_SECRET_LENGTH) {
    add("RATE_LIMIT_KEY_SECRET", `at least ${MIN_RATE_LIMIT_KEY_SECRET_LENGTH} characters`);
  }
  if (deploy && !present(raw.RATE_LIMIT_KEY_SECRET)) add("RATE_LIMIT_KEY_SECRET", `required in ${tier}`);
  if (deploy && present(raw.RATE_LIMIT_KEY_SECRET) && /not-real/i.test(raw.RATE_LIMIT_KEY_SECRET)) {
    add("RATE_LIMIT_KEY_SECRET", `must not be a local placeholder in ${tier}`);
  }
  if (present(raw.RATE_LIMIT_KEY_SECRET)) {
    const reused = SECRET_ENV_NAMES.filter((name) => name !== "RATE_LIMIT_KEY_SECRET" && raw[name] === raw.RATE_LIMIT_KEY_SECRET);
    for (const name of reused) add("RATE_LIMIT_KEY_SECRET", `must differ from ${name} (its own value)`);
  }
  if (raw.DIAG_ERROR_ROUTE_ENABLED === "true" && tier === "production") {
    add("DIAG_ERROR_ROUTE_ENABLED", "must not be true in production (R-18)");
  }

  // 04-02 (RL-23, R-16, R-18, R-32): the job runner's bearer. Its own secret (never the cron or service key), long and
  // printable wherever it is set; the rotation slot needs a current secret and must differ from it. Drill kinds never
  // run in production.
  const runnerSecret = raw.JOBS_RUNNER_SECRET;
  const runnerNext = raw.JOBS_RUNNER_SECRET_NEXT;
  const runnerRule = `at least ${MIN_JOBS_RUNNER_SECRET_LENGTH} printable ASCII characters without spaces`;
  if (present(runnerSecret) && !JOBS_RUNNER_SECRET_PATTERN.test(runnerSecret)) add("JOBS_RUNNER_SECRET", runnerRule);
  if (present(runnerNext) && !JOBS_RUNNER_SECRET_PATTERN.test(runnerNext)) add("JOBS_RUNNER_SECRET_NEXT", runnerRule);
  if (present(runnerNext) && !present(runnerSecret)) add("JOBS_RUNNER_SECRET_NEXT", "requires JOBS_RUNNER_SECRET");
  if (present(runnerNext) && runnerNext === runnerSecret) add("JOBS_RUNNER_SECRET_NEXT", "must differ from JOBS_RUNNER_SECRET");
  if (present(runnerSecret) && runnerSecret === raw.CRON_SECRET) {
    add("JOBS_RUNNER_SECRET", "must differ from CRON_SECRET (a dedicated runner secret, R-16)");
  }
  if (raw.JOBS_DRILL_ENABLED === "true" && tier === "production") {
    add("JOBS_DRILL_ENABLED", "must not be true in production (R-32)");
  }
  // 04-04 (R-1): ops alerts are emailed to one address; production must have one (staging may leave it unset: the
  // alerts then stay visible in ops.alerts and the ops report). The shape (an email address) is checked above.
  if (tier === "production" && !present(raw.OPS_ALERT_EMAIL)) add("OPS_ALERT_EMAIL", "required in production (R-1)");

  // V2-13b 13B-01 (D-1..D-3, SUB §10.1): billing. The Fake never runs in production; a Razorpay key id has the Razorpay shape in
  // every tier, production refuses a test-mode key and the other tiers a live one; the billing clock override never reaches a
  // deploy tier. Production with BILLING_PROVIDER=razorpay set explicitly needs the key pair and the webhook secret.
  // 13B-08a (adv L-6): the Fake (and its unauthenticated control route) only in the local tiers; staging uses Razorpay test mode.
  if (raw.BILLING_PROVIDER === "fake" && DEPLOY_TIERS.includes(tier)) add("BILLING_PROVIDER", "must not be fake in staging or production (D-2)");
  if (present(raw.RAZORPAY_KEY_ID)) {
    if (!RAZORPAY_KEY_ID_PATTERN.test(raw.RAZORPAY_KEY_ID)) add("RAZORPAY_KEY_ID", "must be a Razorpay key id (rzp_test_... or rzp_live_...)");
    else if (tier === "production" && raw.RAZORPAY_KEY_ID.startsWith(RAZORPAY_TEST_KEY_PREFIX)) {
      add("RAZORPAY_KEY_ID", "must not be a test-mode key (rzp_test_) in production");
    } else if (tier !== "production" && !raw.RAZORPAY_KEY_ID.startsWith(RAZORPAY_TEST_KEY_PREFIX)) {
      add("RAZORPAY_KEY_ID", `must be a test-mode key (rzp_test_) in ${tier}`);
    }
  }
  if (present(raw.RAZORPAY_KEY_ID) !== present(raw.RAZORPAY_KEY_SECRET)) {
    add(present(raw.RAZORPAY_KEY_ID) ? "RAZORPAY_KEY_SECRET" : "RAZORPAY_KEY_ID", "RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are set together");
  }
  if (deploy && present(raw.RAZORPAY_WEBHOOK_SECRET) && raw.RAZORPAY_WEBHOOK_SECRET.length < MIN_RAZORPAY_WEBHOOK_SECRET_LENGTH) {
    add("RAZORPAY_WEBHOOK_SECRET", `at least ${MIN_RAZORPAY_WEBHOOK_SECRET_LENGTH} characters in ${tier}`);
  }
  if (tier === "production" && raw.BILLING_PROVIDER === "razorpay") {
    for (const name of ["RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"] as const) {
      if (!present(raw[name])) add(name, "required in production when BILLING_PROVIDER=razorpay");
    }
  }
  if (present(raw.TEST_NOW)) {
    if (!TEST_CLOCK_TIERS.includes(tier)) add("TEST_NOW", `must not be set in ${tier} (D-3)`);
    else if (!Number.isFinite(Date.parse(raw.TEST_NOW))) add("TEST_NOW", "must be an ISO 8601 time");
  }

  // 03-11b (AUTH-03, PO-A3, R-16, R-17, R-31): auth email. Off (`disabled`) unless chosen; staging must choose (a real
  // provider, or disabled until the PO's provider account exists); production sends through a real provider (04-00b:
  // resend until go-live, ses after it). Mailpit is a loopback catcher for local lanes only. SES and Resend need the
  // sender address, their credential and the hook secret that authenticates the Send Email hook calls they serve.
  const emailProvider = raw.EMAIL_PROVIDER ?? (deploy ? undefined : "disabled");
  if (deploy && !present(raw.EMAIL_PROVIDER)) add("EMAIL_PROVIDER", `required in ${tier} (resend or ses, or disabled in staging)`);
  if (tier === "production" && present(raw.EMAIL_PROVIDER) && !(REAL_EMAIL_PROVIDERS as readonly string[]).includes(raw.EMAIL_PROVIDER)) {
    add("EMAIL_PROVIDER", "must be resend or ses in production");
  }
  if (emailProvider === "mailpit") {
    if (!MAILPIT_TIERS.includes(tier)) add("EMAIL_PROVIDER", `must not be mailpit in ${tier}`);
    if (!present(raw.MAILPIT_API_URL)) add("MAILPIT_API_URL", "required when EMAIL_PROVIDER=mailpit");
    if (!present(raw.EMAIL_FROM)) add("EMAIL_FROM", "required when EMAIL_PROVIDER=mailpit");
  }
  if (present(raw.MAILPIT_API_URL) && !isLoopbackUrl(raw.MAILPIT_API_URL)) add("MAILPIT_API_URL", "must be a loopback URL");
  if (emailProvider === "ses") {
    if (!present(raw.EMAIL_FROM)) add("EMAIL_FROM", "required when EMAIL_PROVIDER=ses");
    if (!present(raw.SES_ACCESS_KEY_ID)) add("SES_ACCESS_KEY_ID", "required when EMAIL_PROVIDER=ses (R-31)");
    if (!present(raw.SES_SECRET_ACCESS_KEY)) add("SES_SECRET_ACCESS_KEY", "required when EMAIL_PROVIDER=ses (R-31)");
    if (!present(raw.SEND_EMAIL_HOOK_SECRET)) add("SEND_EMAIL_HOOK_SECRET", "required when EMAIL_PROVIDER=ses");
  }
  // 04-00b: Resend (PO decision 2026-11-13). The key is checked in every tier (no silent fallback to `disabled`).
  if (emailProvider === "resend") {
    if (!present(raw.EMAIL_FROM)) add("EMAIL_FROM", "required when EMAIL_PROVIDER=resend");
    if (!present(raw.RESEND_API_KEY)) add("RESEND_API_KEY", "required when EMAIL_PROVIDER=resend");
    if (!present(raw.SEND_EMAIL_HOOK_SECRET)) add("SEND_EMAIL_HOOK_SECRET", "required when EMAIL_PROVIDER=resend");
  }
  if (present(raw.RESEND_API_KEY) && !RESEND_API_KEY_PATTERN.test(raw.RESEND_API_KEY.trim())) {
    add("RESEND_API_KEY", "must be a Resend API key (re_ followed by 16 to 200 letters, digits, _ or -)");
  }
  // 04-00b: the Resend key never reaches the browser bundle: a NEXT_PUBLIC_ name for it, or a Resend-key-shaped value in
  // any public name, is refused in every tier (Next inlines NEXT_PUBLIC_* values into every page).
  for (const [name, why] of Object.entries(SERVER_ONLY_SECRET_PUBLIC_NAMES)) {
    if (present(raw[name])) add(name, `must not be set: ${why}`);
  }
  for (const [name, value] of Object.entries(raw)) {
    if (name.startsWith("NEXT_PUBLIC_") && present(value) && /^re_[A-Za-z0-9_-]{16,}/.test(value.trim())) {
      add(name, "must not hold a Resend API key (server only, RESEND_API_KEY)");
    }
  }
  if (present(raw.SES_ACCESS_KEY_ID) && !SES_ACCESS_KEY_ID_PATTERN.test(raw.SES_ACCESS_KEY_ID)) {
    add("SES_ACCESS_KEY_ID", "must be an IAM user access key id (AKIA followed by 16 characters)");
  }
  if (present(raw.SES_SECRET_ACCESS_KEY) && raw.SES_SECRET_ACCESS_KEY.length < 40) {
    add("SES_SECRET_ACCESS_KEY", "must be at least 40 characters");
  }
  if (tier === "production" && !present(raw.SEND_EMAIL_HOOK_SECRET)) add("SEND_EMAIL_HOOK_SECRET", "required in production");
  if (present(raw.SEND_EMAIL_HOOK_SECRET)) {
    const key = hookSecretKey(raw.SEND_EMAIL_HOOK_SECRET);
    if (key === null) add("SEND_EMAIL_HOOK_SECRET", "must be formatted v1,whsec_<base64> (as Supabase shows it)");
    else if (key.length < MIN_SEND_EMAIL_HOOK_KEY_BYTES) {
      add("SEND_EMAIL_HOOK_SECRET", `the decoded key must be at least ${MIN_SEND_EMAIL_HOOK_KEY_BYTES} bytes`);
    } else if (deploy && /not-real/i.test(key)) add("SEND_EMAIL_HOOK_SECRET", `must not be a local placeholder in ${tier}`);
  }

  // 03-12a (FT-05, R-17): the breached-password check is off unless chosen and must be on in production. Only local
  // tiers may point it at another range API; test and e2e only at a loopback fake, and with the check on they must
  // (a test lane never reaches the public API). ci cannot override, so it cannot turn the check on.
  if (tier === "production" && raw.PWNED_CHECK !== "on") add("PWNED_CHECK", "must be on in production (FT-05)");
  if (present(raw.PWNED_API_BASE_URL)) {
    if (!PWNED_OVERRIDE_TIERS.includes(tier)) add("PWNED_API_BASE_URL", `must not be set in ${tier} (the public API is fixed)`);
    else if (tier !== "development" && !isLoopbackUrl(raw.PWNED_API_BASE_URL)) {
      add("PWNED_API_BASE_URL", `must be a loopback URL in ${tier}`);
    }
  }
  if (raw.PWNED_CHECK === "on" && LOOPBACK_TIERS.includes(tier) && !present(raw.PWNED_API_BASE_URL)) {
    add("PWNED_CHECK", `on in ${tier} needs a loopback PWNED_API_BASE_URL (no public network from a test lane)`);
  }

  // 03-12c (C43, R-17, R-22): production must show a real Turnstile widget; local and test tiers only Cloudflare's
  // test keys (the e2e lane fulfils the script with a local stub); staging may run without one until PO action E7.
  const rumRate = raw.NEXT_PUBLIC_RUM_SAMPLE_RATE;
  if (present(rumRate) && !(Number.isFinite(Number(rumRate)) && Number(rumRate) >= 0 && Number(rumRate) <= 1)) {
    add("NEXT_PUBLIC_RUM_SAMPLE_RATE", "must be a number from 0 to 1");
  }
  const turnstileKey = raw.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const isTestTurnstileKey = present(turnstileKey) && (TURNSTILE_TEST_SITE_KEYS as readonly string[]).includes(turnstileKey);
  if (present(turnstileKey) && !TURNSTILE_SITE_KEY_PATTERN.test(turnstileKey)) {
    add("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "must be a Cloudflare Turnstile site key (<digit>x<16-64 characters>)");
  }
  if (tier === "production") {
    if (!present(turnstileKey)) add("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "required in production (C43)");
    else if (isTestTurnstileKey) add("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "must not be a Cloudflare test key in production");
  }
  if (TURNSTILE_TEST_KEY_TIERS.includes(tier) && present(turnstileKey) && !isTestTurnstileKey) {
    add("NEXT_PUBLIC_TURNSTILE_SITE_KEY", `must be one of Cloudflare's test site keys in ${tier}`);
  }

  // 05-07b (R-46): the server-side Turnstile check of invite acceptance (the Auth admin API skips GoTrue's CAPTCHA).
  // Production needs a real secret; staging may run without one (invite acceptance then refuses, never skips the check);
  // local tiers only Cloudflare's test secrets. The verify URL is fixed except for a loopback fake in test/e2e.
  const turnstileSecret = raw.TURNSTILE_SECRET_KEY;
  const isTestTurnstileSecret = present(turnstileSecret) && isTurnstileTestSecret(turnstileSecret);
  if (present(turnstileSecret) && !TURNSTILE_SECRET_KEY_PATTERN.test(turnstileSecret)) {
    add("TURNSTILE_SECRET_KEY", "must be a Cloudflare Turnstile secret key (<digit>x<16-80 characters>)");
  }
  if (tier === "production" && !present(turnstileSecret)) add("TURNSTILE_SECRET_KEY", "required in production (R-46)");
  if (deploy && isTestTurnstileSecret) add("TURNSTILE_SECRET_KEY", `must not be a Cloudflare test secret in ${tier}`);
  if (TURNSTILE_TEST_KEY_TIERS.includes(tier) && present(turnstileSecret) && !isTestTurnstileSecret) {
    add("TURNSTILE_SECRET_KEY", `must be one of Cloudflare's test secrets in ${tier}`);
  }
  if (present(raw.TURNSTILE_VERIFY_URL)) {
    if (!TURNSTILE_VERIFY_OVERRIDE_TIERS.includes(tier)) {
      add("TURNSTILE_VERIFY_URL", `must not be set in ${tier} (Cloudflare's siteverify is fixed)`);
    } else if (!isLoopbackUrl(raw.TURNSTILE_VERIFY_URL)) {
      add("TURNSTILE_VERIFY_URL", `must be a loopback URL in ${tier}`);
    }
  }

  // 03-13 H-ENV: the publishable key is inlined into every page's JavaScript; a secret key there hands RLS-bypassing
  // access to anyone who opens the site. The secret key slot must not hold a publishable key either (system paths
  // would silently run without their privileges). Checked in every tier, by prefix and by decoded JWT role.
  const publishableKind = present(raw.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) ? supabaseKeyKind(raw.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) : null;
  if (publishableKind === "secret" || publishableKind === "service-role-jwt" || publishableKind === "other-jwt") {
    add(
      "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
      `must not be a secret key (${SECRET_KEY_PREFIX}... or a JWT whose role is not anon): it is inlined into every page`,
    );
  }
  const secretKind = present(raw.SUPABASE_SECRET_KEY) ? supabaseKeyKind(raw.SUPABASE_SECRET_KEY) : null;
  if (secretKind === "publishable" || secretKind === "anon-jwt" || secretKind === "other-jwt") {
    add("SUPABASE_SECRET_KEY", `must not be a publishable key (${PUBLISHABLE_KEY_PREFIX}... or a JWT whose role is not service_role)`);
  }

  // 03-13 M-PREVIEW: staging and production secrets run only in a Vercel production deployment (or off Vercel, where
  // VERCEL_ENV is unset). The tier is still never inferred from VERCEL_ENV (R-11); this only refuses a deploy tier on a
  // preview or development deployment, which would run any pushed branch with those secrets and no PO approval (R-9).
  if (deploy && present(raw.VERCEL_ENV) && raw.VERCEL_ENV !== DEPLOY_VERCEL_ENV) {
    add("VERCEL_ENV", `must be ${DEPLOY_VERCEL_ENV} when APP_ENV=${tier} (no preview or development deployment with ${tier} secrets)`);
  }
  // V2-06 06-06 (R-21): a deployment id reaches `data-dpl-id`, `?dpl=` asset URLs and `/api/session-status`; any other
  // shape is refused in every tier (it is never echoed).
  for (const name of DEPLOYMENT_ID_NAMES) {
    if (present(raw[name]) && !DEPLOYMENT_ID_PATTERN.test(raw[name])) add(name, DEPLOYMENT_ID_RULE);
  }
  // The demo deployment (staging tier, C1) is bound to main by demoIssues instead.
  if (tier === "staging" && raw.APP_ENV !== DEMO_APP_ENV && present(raw.VERCEL_GIT_COMMIT_REF) && !STAGING_GIT_BRANCHES.includes(raw.VERCEL_GIT_COMMIT_REF)) {
    add("VERCEL_GIT_COMMIT_REF", `must be ${STAGING_GIT_BRANCHES.join(" or ")} when APP_ENV=staging (staging deploys no other branch)`);
  }
  // C2 (PO decision 2026-12-21): production deploys only main, never a stray branch.
  if (tier === "production" && present(raw.VERCEL_GIT_COMMIT_REF) && raw.VERCEL_GIT_COMMIT_REF !== PRODUCTION_GIT_BRANCH) {
    add("VERCEL_GIT_COMMIT_REF", `must be ${PRODUCTION_GIT_BRANCH} when APP_ENV=production (production deploys only that branch)`);
  }

  if (LOOPBACK_TIERS.includes(tier)) {
    if (present(supabaseUrl) && !isLoopbackUrl(supabaseUrl)) add("NEXT_PUBLIC_SUPABASE_URL", `must be a loopback URL in ${tier}`);
    if (present(appUrl) && !isLoopbackUrl(appUrl)) add("NEXT_PUBLIC_APP_URL", `must be a loopback URL in ${tier}`);
  }

  if (deploy) {
    if (messaging === "dev") add("MESSAGING_PROVIDER", `must not be dev in ${tier}`);
    if (messaging === "disabled" && tier === "production") add("MESSAGING_PROVIDER", "must not be disabled in production");
    if (messaging === "sink" && tier === "production") add("MESSAGING_PROVIDER", "must not be sink in production");
    if (messaging === "msg91") {
      if (!present(raw.MSG91_INTEGRATED_NUMBER) && !present(raw.MSG91_SENDER_ID)) {
        add("MSG91_INTEGRATED_NUMBER", "MSG91_INTEGRATED_NUMBER or MSG91_SENDER_ID required when MESSAGING_PROVIDER=msg91");
      }
      if (!present(raw.MSG91_WEBHOOK_SECRET)) add("MSG91_WEBHOOK_SECRET", "required when MESSAGING_PROVIDER=msg91");
    }
    if (messaging === "twilio" && !present(raw.TWILIO_WHATSAPP_FROM)) {
      add("TWILIO_WHATSAPP_FROM", "required when MESSAGING_PROVIDER=twilio (no sandbox default)");
    }
    if (raw.AI_PROVIDER === "mock") add("AI_PROVIDER", `must not be mock in ${tier}`);

    if (present(supabaseUrl) && (!isHttpsUrl(supabaseUrl) || isLoopbackUrl(supabaseUrl))) {
      add("NEXT_PUBLIC_SUPABASE_URL", `must be a non-loopback https URL in ${tier}`);
    }
    // 04-00 (review A L-2): the project URL and the app URL are origins; credentials, a path, a query or a fragment
    // there are a paste error at best (every client call and patient link is built by appending to them).
    for (const [key, value] of [["NEXT_PUBLIC_SUPABASE_URL", supabaseUrl], ["NEXT_PUBLIC_APP_URL", appUrl]] as const) {
      if (present(value) && !isBareOrigin(value)) {
        add(key, `must be a bare https origin in ${tier} (no credentials, path, query or fragment)`);
      }
    }
    // R-K: hosted projects issue only `sb_publishable_` / `sb_secret_` keys; anything else in a deploy tier is a
    // local-stack key, a legacy JWT or a paste error (a swapped key is refused below, in every tier).
    const publishable = raw.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    if (present(publishable) && isLocalDemoKey(publishable)) {
      add("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", `must not be a local-stack key in ${tier}`);
    } else if (present(publishable) && ["opaque", "anon-jwt"].includes(supabaseKeyKind(publishable))) {
      add("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", `must be a publishable key (${PUBLISHABLE_KEY_PREFIX}...) in ${tier} (R-K)`);
    }
    if (!present(raw.SUPABASE_SECRET_KEY)) add("SUPABASE_SECRET_KEY", `required in ${tier}`);
    else if (isLocalDemoKey(raw.SUPABASE_SECRET_KEY)) add("SUPABASE_SECRET_KEY", `must not be a local-stack key in ${tier}`);
    else if (["opaque", "service-role-jwt"].includes(supabaseKeyKind(raw.SUPABASE_SECRET_KEY))) {
      add("SUPABASE_SECRET_KEY", `must be a secret key (${SECRET_KEY_PREFIX}...) in ${tier} (R-K)`);
    }
    if (present(appUrl) && (!isHttpsUrl(appUrl) || isLoopbackUrl(appUrl))) {
      add("NEXT_PUBLIC_APP_URL", `must be a non-loopback https URL in ${tier}`);
    }
    if (!present(raw.CRON_SECRET) || raw.CRON_SECRET.length < MIN_CRON_SECRET_LENGTH) {
      add("CRON_SECRET", `required in ${tier}, at least ${MIN_CRON_SECRET_LENGTH} characters`);
    }
    if (!present(runnerSecret)) add("JOBS_RUNNER_SECRET", `required in ${tier} (the pg_cron runner bearer, 04-P8)`);
    for (const [name, why] of Object.entries(RETIRED_NAMES)) {
      if (present(raw[name])) add(name, `must not be set in ${tier}: ${why}`);
    }
  }

  return issues;
}

/**
 * Parses an environment record into the typed {@link Env}. Throws {@link EnvConfigError} listing every broken rule
 * as `KEY: rule`; values are never echoed.
 */
export function parseEnv(source: EnvSource): Env {
  const raw = normalise(source);
  const { tier, demo, issue: tierIssue } = resolveTier(raw);
  const shaped = shapeSchema.safeParse(raw, { error: shapeErrorMap });

  const issues: string[] = [];
  if (tierIssue) issues.push(tierIssue);
  if (!shaped.success) {
    for (const i of shaped.error.issues) issues.push(`${i.path.join(".")}: ${i.message}`);
  }
  if (tier) issues.push(...tierIssues(raw, tier));
  if (demo) issues.push(...demoIssues(raw));

  const unique = [...new Set(issues)];
  if (unique.length > 0 || !shaped.success || !tier) {
    throw new EnvConfigError(unique.length > 0 ? unique : ["APP_ENV: invalid"], tier ?? "unresolved");
  }

  const s: Shape = shaped.data;
  const defaulted = DEFAULTED_TIERS.includes(tier);
  return {
    ...s,
    NODE_ENV: s.NODE_ENV ?? "development",
    APP_ENV: tier,
    // Both are checked above: present, or defaulted in development/test.
    NEXT_PUBLIC_APP_URL: s.NEXT_PUBLIC_APP_URL ?? (defaulted ? DEFAULT_LOCAL_APP_URL : ""),
    MESSAGING_PROVIDER: s.MESSAGING_PROVIDER ?? "dev",
    API_V1_ENABLED: s.API_V1_ENABLED === "true",
    AI_ENABLED: s.AI_ENABLED === "true",
    DIAG_ERROR_ROUTE_ENABLED: s.DIAG_ERROR_ROUTE_ENABLED === "true",
    SITE_NOINDEX: s.SITE_NOINDEX === "true",
    JOBS_DRILL_ENABLED: s.JOBS_DRILL_ENABLED === "true",
    // Checked above: present in staging/production.
    EMAIL_PROVIDER: s.EMAIL_PROVIDER ?? "disabled",
    BILLING_PROVIDER: s.BILLING_PROVIDER ?? (DEPLOY_TIERS.includes(tier) ? "razorpay" : "fake"),
    PWNED_CHECK: s.PWNED_CHECK ?? "off",
    PWNED_API_BASE_URL: s.PWNED_API_BASE_URL ?? PWNED_API_PUBLIC_BASE_URL,
    TURNSTILE_VERIFY_URL: s.TURNSTILE_VERIFY_URL ?? TURNSTILE_VERIFY_PUBLIC_URL,
  };
}

/**
 * The boot check (P1-15: "production boot fails without real providers"). Called from `next.config.ts` and from
 * `instrumentation.ts` `register()`. Throws {@link EnvConfigError}; returns the parsed environment otherwise.
 */
export function assertDeployEnv(source: EnvSource): Env {
  return parseEnv(source);
}

export function isDeployTier(tier: AppEnv): boolean {
  return DEPLOY_TIERS.includes(tier);
}

function requirePublic(name: string, value: string | undefined, url: boolean): string {
  if (!present(value)) throw new EnvConfigError([`${name}: required`], "public");
  if (url && hostOf(value) === null) throw new EnvConfigError([`${name}: must be a valid URL`], "public");
  return value;
}

/**
 * V2-14 14-01: true only under `next dev` (Next sets NODE_ENV=development there; every `next build`, the e2e and CI
 * servers included, runs with NODE_ENV=production). Used for developer tooling only (the CSP's `'unsafe-eval'` for
 * React's dev overlay), never to tell a test deployment from production: that is the APP_ENV tier.
 */
export function isNextDev(): boolean {
  return process.env.NODE_ENV === "development";
}

/**
 * The public values, for browser and server code alike. Each getter is an explicit `process.env.NEXT_PUBLIC_*` read
 * (never `process.env` as a whole) so Next inlines it into client bundles; it validates on access, so importing this
 * module never throws. The tier rules for these keys run at boot ({@link assertDeployEnv}).
 */
export const publicEnv = {
  get NEXT_PUBLIC_SUPABASE_URL(): string {
    return requirePublic("NEXT_PUBLIC_SUPABASE_URL", process.env.NEXT_PUBLIC_SUPABASE_URL, true);
  },
  get NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY(): string {
    return requirePublic("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, false);
  },
  /** 03-12c: the Turnstile site key, or undefined when the widget is off (blank counts as unset). */
  get NEXT_PUBLIC_TURNSTILE_SITE_KEY(): string | undefined {
    const value = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    return present(value) ? value : undefined;
  },
  /** 09E-02 (R-20): the share of sessions that send real-user timings (0 to 1; unset or invalid = every session). */
  get NEXT_PUBLIC_RUM_SAMPLE_RATE(): number {
    const value = process.env.NEXT_PUBLIC_RUM_SAMPLE_RATE;
    const rate = present(value) ? Number(value) : 1;
    return Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 1;
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// `.env.example` metadata (I-07). `scripts/ci/env-example.mjs` renders it; CI `static` checks the file is in sync.
// ---------------------------------------------------------------------------------------------------------------------

export interface EnvDoc {
  group: string;
  /** What the key is and its rules, one line each. */
  notes: string[];
  /** The value written into `.env.example`: a non-secret example or a placeholder. Never a real value. */
  example: string;
}

/** Placeholder for deployment-only secrets; `.env.example` writes these keys commented out. */
export const SET_IN_VERCEL = "<set in Vercel>";

export const ENV_DOCS: Record<
  Exclude<
    EnvName,
    "NODE_ENV" | "VERCEL_REGION" | "VERCEL_GIT_COMMIT_SHA" | "VERCEL_ENV" | "VERCEL_GIT_COMMIT_REF" | "VERCEL_DEPLOYMENT_ID"
  >,
  EnvDoc
> = {
  APP_ENV: {
    group: "Deployment tier",
    notes: [
      "development | test | e2e | ci | staging | production. Required when NODE_ENV=production; never inferred from VERCEL_ENV.",
      "staging and production are fail-closed: real providers, https non-loopback URLs, no stale names (R-11).",
    ],
    example: "development",
  },
  NEXT_PUBLIC_SUPABASE_URL: {
    group: "Supabase",
    notes: ["Project URL. Loopback only in test/e2e/ci; https and non-loopback in staging/production."],
    example: "http://127.0.0.1:54321",
  },
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: {
    group: "Supabase",
    notes: [
      "Publishable (sb_publishable_...) or legacy anon JWT key (R-K). Formerly NEXT_PUBLIC_SUPABASE_ANON_KEY.",
      "Local stack: `npx supabase status -o env`. staging/production: an sb_publishable_ key only.",
      "Inlined into every page: a secret key (sb_secret_... or a non-anon JWT) is refused in every tier (03-13).",
    ],
    example: "<publishable key>",
  },
  SUPABASE_SECRET_KEY: {
    group: "Supabase",
    notes: [
      "Secret (sb_secret_...) or legacy service-role JWT key (R-K). Formerly SUPABASE_SERVICE_ROLE_KEY. Server only.",
      "Required in staging/production (an sb_secret_ key only); optional locally (system paths fail without it).",
      "A publishable key (sb_publishable_... or a non-service_role JWT) is refused in every tier (03-13).",
    ],
    example: SET_IN_VERCEL,
  },
  NEXT_PUBLIC_APP_URL: {
    group: "App",
    notes: [
      "Base URL for patient-facing links. Defaults to http://localhost:3000 in development and test only.",
      "Required in e2e/ci/staging/production; https and non-loopback in staging/production.",
    ],
    example: DEFAULT_LOCAL_APP_URL,
  },
  CRON_SECRET: {
    group: "App",
    notes: [
      `Bearer secret for /api/cron/* (until 04-03a/b delete them) and /api/diag/error. Required in staging/production, at least ${MIN_CRON_SECRET_LENGTH} characters (I-07).`,
      "Never the job runner's bearer (JOBS_RUNNER_SECRET, R-27). Unset locally means every cron call is refused.",
    ],
    example: SET_IN_VERCEL,
  },
  JOBS_RUNNER_SECRET: {
    group: "Jobs",
    notes: [
      `Bearer pg_cron sends to POST /api/jobs/run (04-02, RL-23); the same value is the Vault secret jobs_runner_secret.`,
      `Required in staging/production; ${MIN_JOBS_RUNNER_SECRET_LENGTH}+ printable characters, no spaces (openssl rand -hex 32). Unset = every runner call is refused.`,
    ],
    example: SET_IN_VERCEL,
  },
  JOBS_RUNNER_SECRET_NEXT: {
    group: "Jobs",
    notes: [
      "Rotation slot: also accepted by /api/jobs/run while Vault moves to the new value; must differ from JOBS_RUNNER_SECRET.",
      "Unset outside a rotation (docs/runbooks/jobs.md).",
    ],
    example: SET_IN_VERCEL,
  },
  JOBS_DRILL_ENABLED: {
    group: "Jobs",
    notes: ["true | false (default false). Runs the drill.* job kinds (ops.drill_enqueue); refused in production (R-32)."],
    example: "false",
  },
  OPS_ALERT_EMAIL: {
    group: "Jobs",
    notes: [
      "Ops alert inbox (04-04, R-1): the alert.notify job emails every alert there through EMAIL_PROVIDER. One address.",
      "Required in production; optional elsewhere (unset = alerts stay in ops.alerts and the ops report).",
      "Alert emails carry rule names, counts, timestamps and ids only (no PHI). Local lanes: ops-alerts@example.test.",
    ],
    example: "ops-alerts@example.com",
  },
  API_V1_ENABLED: {
    group: "App",
    notes: ["true | false (default false). The voice-bot API v1 switch; allowed in every tier (12A-05, C-3); each clinic also has its own switch."],
    example: "false",
  },
  MESSAGING_PROVIDER: {
    group: "Messaging",
    notes: [
      "dev | disabled | sink | msg91 | twilio | gupshup. Defaults to dev in development and test only.",
      "staging: not dev (disabled or sink allowed until accounts exist, R-16/R-9); production: a real provider.",
      "sink: the job runner 'sends' with no network, file or recipient (V2-04 04-03a); e2e uses it.",
    ],
    example: "dev",
  },
  MSG91_AUTH_KEY: {
    group: "Messaging",
    notes: ["Required when MESSAGING_PROVIDER=msg91 (every tier)."],
    example: SET_IN_VERCEL,
  },
  MSG91_INTEGRATED_NUMBER: {
    group: "Messaging",
    notes: ["WhatsApp integrated number; this or MSG91_SENDER_ID is required for msg91 in staging/production."],
    example: SET_IN_VERCEL,
  },
  MSG91_SENDER_ID: {
    group: "Messaging",
    notes: ["SMS sender id (used when MSG91_INTEGRATED_NUMBER is unset)."],
    example: SET_IN_VERCEL,
  },
  MSG91_DLT_TE_ID: {
    group: "Messaging",
    notes: ["DLT template entity id for SMS (optional)."],
    example: SET_IN_VERCEL,
  },
  MSG91_WEBHOOK_SECRET: {
    group: "Messaging",
    notes: [
      "Shared secret MSG91 sends in the x-webhook-secret header (R-32; not MESSAGING_WEBHOOK_SECRET).",
      "Required for msg91 in staging/production; unset means every webhook is refused.",
    ],
    example: SET_IN_VERCEL,
  },
  TWILIO_ACCOUNT_SID: {
    group: "Messaging",
    notes: ["Required when MESSAGING_PROVIDER=twilio."],
    example: SET_IN_VERCEL,
  },
  TWILIO_AUTH_TOKEN: {
    group: "Messaging",
    notes: ["Required when MESSAGING_PROVIDER=twilio."],
    example: SET_IN_VERCEL,
  },
  TWILIO_FROM_PHONE: {
    group: "Messaging",
    notes: ["Required when MESSAGING_PROVIDER=twilio."],
    example: SET_IN_VERCEL,
  },
  TWILIO_WHATSAPP_FROM: {
    group: "Messaging",
    notes: ["Required for twilio in staging/production (the sandbox number is a local default only)."],
    example: SET_IN_VERCEL,
  },
  GUPSHUP_API_KEY: {
    group: "Messaging",
    notes: ["Required when MESSAGING_PROVIDER=gupshup."],
    example: SET_IN_VERCEL,
  },
  GUPSHUP_APP_NAME: {
    group: "Messaging",
    notes: ["Required when MESSAGING_PROVIDER=gupshup."],
    example: SET_IN_VERCEL,
  },
  GUPSHUP_SRC_PHONE: {
    group: "Messaging",
    notes: ["Required when MESSAGING_PROVIDER=gupshup."],
    example: SET_IN_VERCEL,
  },
  AI_ENABLED: {
    group: "AI",
    notes: [
      "true | false (default false). Deploy-level AI kill switch (AI_STRATEGY §4.6); the platform flag platform_settings.ai_features is the other.",
      "When true in a production build: AI_PROVIDER, GOOGLE_VERTEX_PROJECT, GOOGLE_VERTEX_LOCATION, AI_MODEL_ID and GOOGLE_VERTEX_CREDENTIALS are required (AI-06 L1).",
    ],
    example: "false",
  },
  AI_PROVIDER: {
    group: "AI",
    notes: [`${AI_PROVIDERS.join(" | ")} (the only provider of v2.0, AI_STRATEGY §3.2); mock is the offline marker of the Vitest lane and is refused in staging/production.`],
    example: "vertex",
  },
  GOOGLE_VERTEX_PROJECT: {
    group: "AI",
    notes: ["The dedicated production AI project (AI §3.2, PO action 12B-P1). Never the eval project."],
    example: SET_IN_VERCEL,
  },
  GOOGLE_VERTEX_LOCATION: {
    group: "AI",
    notes: [`${AI_VERTEX_LOCATION} only (in-India processing, AI §3.1); any other value is refused.`],
    example: AI_VERTEX_LOCATION,
  },
  AI_MODEL_ID: {
    group: "AI",
    notes: ["Exact model id, e.g. gemini-3.5-flash-lite (12B D-3). A change needs an L3 eval report (AI §7)."],
    example: "gemini-3.5-flash-lite",
  },
  GOOGLE_VERTEX_CREDENTIALS: {
    group: "AI",
    notes: [
      "Base64 of the service-account key JSON (roles/aiplatform.user only). Vercel Sensitive. Server only. Never in a file in the repo (12B D-2).",
    ],
    example: SET_IN_VERCEL,
  },
  AI_VERTEX_BASE_URL: {
    group: "AI",
    notes: ["Test lanes only: a loopback Vertex stub (development, test, e2e, ci). Refused in staging and production."],
    example: "",
  },
  ERROR_INGEST_KEY: {
    group: "Observability",
    notes: [
      `Error-sink ingest key (03-09b, R-7), at least ${MIN_ERROR_INGEST_KEY_LENGTH} characters. Server only.`,
      "Its SHA-256 (hex) is the vault secret ops_error_ingest_key_sha256 (docs/runbooks/error-sink.md, PO action E9).",
      "Required in production; unset elsewhere means errors are logged but not written to ops.error_events.",
    ],
    example: SET_IN_VERCEL,
  },
  SESSION_CONTEXT_SECRET: {
    group: "Supabase",
    notes: [
      `HMAC-SHA256 key of the signed session-context cookie (V2-09d), at least ${MIN_SESSION_CONTEXT_SECRET_LENGTH} characters. Server only.`,
      "Generate with: openssl rand -hex 32. Rotating it only makes every open session look its clinic context up once more.",
      "Required in production; unset elsewhere means no context cookie (every request reads the context from the database).",
    ],
    example: SET_IN_VERCEL,
  },
  RATE_LIMIT_KEY_SECRET: {
    group: "Supabase",
    notes: [
      `HMAC-SHA256 key of the per-address rate-limit keys (V2-12A 12A-06a), at least ${MIN_RATE_LIMIT_KEY_SECRET_LENGTH} characters. Server only.`,
      "Generate with: openssl rand -hex 32; its own value. Rotating it only starts the per-address counts afresh.",
      "Required in staging and production; unset locally means a fixed local key.",
    ],
    example: SET_IN_VERCEL,
  },
  DIAG_ERROR_ROUTE_ENABLED: {
    group: "Observability",
    notes: [
      "true | false (default false). POST /api/diag/error (CRON_SECRET bearer) throws a synthetic error (R-18).",
      "Refused in production; on staging true only during PO action E9.",
    ],
    example: "false",
  },
  SITE_NOINDEX: {
    group: "Observability",
    notes: [
      "true | false (default false). CLQ-20: keeps the deployment out of search engines: X-Robots-Tag: noindex, nofollow, noarchive",
      "on every response (next.config.ts, read at build) and a disallow-all /robots.txt. Set true on the demo environment.",
    ],
    example: "false",
  },
  NEXT_PUBLIC_RUM_SAMPLE_RATE: {
    group: "Observability",
    notes: [
      "Share of browser sessions that send real-user timings to POST /api/rum (09E-02, R-20): a number from 0 to 1.",
      "Unset = 1 (every session). One sampling decision per session; the timings hold no URL, id or text.",
    ],
    example: "1",
  },
  EMAIL_PROVIDER: {
    group: "Email",
    notes: [
      "mailpit | ses | resend | disabled. Who delivers auth email for the Send Email hook (03-11b, AUTH-03).",
      "Defaults to disabled outside staging/production; staging: resend, ses or disabled (R-16); production: resend or ses.",
      "resend until go-live, ses after it (PO decision 2026-11-13, 04-00b).",
      "mailpit (the local stack's catcher, loopback only) is refused in staging and production.",
    ],
    example: "disabled",
  },
  EMAIL_FROM: {
    group: "Email",
    notes: [
      "Sender address, a plain address (no display name). Required for resend, ses and mailpit; for resend and ses it is",
      "an address on the verified domain (no-reply@auth.<domain>).",
    ],
    example: "no-reply@auth.example.com",
  },
  MAILPIT_API_URL: {
    group: "Email",
    notes: ["Local Mailpit API base URL (loopback only). Required when EMAIL_PROVIDER=mailpit."],
    example: "http://127.0.0.1:54324",
  },
  SES_ACCESS_KEY_ID: {
    group: "Email",
    notes: [
      "Access key id of the least-privilege SES IAM user (R-31; ses:SendEmail on one identity). Server only.",
      `Required when EMAIL_PROVIDER=ses. Region is fixed to ${SES_REGION} (PO-A3).`,
      "Not AWS_ACCESS_KEY_ID: Vercel reserves the AWS_* credential and region names for its own runtime.",
    ],
    example: SET_IN_VERCEL,
  },
  SES_SECRET_ACCESS_KEY: {
    group: "Email",
    notes: ["Secret access key of the same IAM user. Server only. Required when EMAIL_PROVIDER=ses."],
    example: SET_IN_VERCEL,
  },
  RESEND_API_KEY: {
    group: "Email",
    notes: [
      "Resend API key (re_...), sending access limited to the auth.<domain> domain (04-00b). Server only: never a",
      "NEXT_PUBLIC_ name (refused in every tier). Required when EMAIL_PROVIDER=resend. Mark it Sensitive in Vercel.",
    ],
    example: SET_IN_VERCEL,
  },
  SEND_EMAIL_HOOK_SECRET: {
    group: "Email",
    notes: [
      "Supabase Auth Send Email hook secret, v1,whsec_<base64> as the dashboard shows it (PO action E8).",
      `Decoded key at least ${MIN_SEND_EMAIL_HOOK_KEY_BYTES} bytes. Required in production and with resend or ses; unset means every hook call is refused (401).`,
    ],
    example: SET_IN_VERCEL,
  },
  PWNED_CHECK: {
    group: "Passwords",
    notes: [
      "on | off (default off). FT-05: change-password and reset reject passwords listed by Pwned Passwords (03-12a).",
      "Only the 5-character SHA-1 prefix leaves the server (k-anonymity). Must be on in production; set on in staging.",
      "If the API is down the password is allowed and a pwned.unavailable warning is logged (fail-open, FT-05).",
    ],
    example: "off",
  },
  PWNED_API_BASE_URL: {
    group: "Passwords",
    notes: [
      `Range API base URL; default ${PWNED_API_PUBLIC_BASE_URL}. Settable only in development, test and e2e`,
      "(loopback only in test/e2e, where PWNED_CHECK=on requires it). Leave unset in ci, staging and production.",
    ],
    example: "",
  },
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: {
    group: "Bot protection",
    notes: [
      "Cloudflare Turnstile site key (public) for sign-in and the reset request (C43, 03-12c). Unset = no widget.",
      "Required in production (a real key; test keys refused). Staging: optional until PO action E7. development,",
      "test, e2e, ci: only Cloudflare's test site keys (1x00000000000000000000AA always passes).",
      "The sign-in/reset secret is set in Supabase Auth -> Bot and Abuse Protection; invite acceptance uses TURNSTILE_SECRET_KEY.",
    ],
    example: "",
  },
  TURNSTILE_SECRET_KEY: {
    group: "Bot protection",
    notes: [
      "Cloudflare Turnstile secret key (server only) for the server-side check of invite acceptance (05-07b, R-46).",
      "Required in production; staging optional (PO action 05-P7; unset = invite acceptance refuses, never skips the check).",
      "development, test, e2e, ci: only Cloudflare's documented test secrets; staging/production: never a test secret.",
    ],
    example: SET_IN_VERCEL,
  },
  NEXT_DEPLOYMENT_ID: {
    group: "Deployment tier",
    notes: [
      "Optional deployment id (1-64 of A-Z a-z 0-9 _ -); wins over Vercel's VERCEL_DEPLOYMENT_ID. Next's deploymentId",
      "(data-dpl-id, ?dpl= assets) and /api/session-status report it, so an open app sees a new deploy (06-06, R-21).",
      "Leave unset on Vercel; the e2e lane sets a fixed value for build and serve.",
    ],
    example: "",
  },
  BILLING_PROVIDER: {
    group: "Billing (SaaS subscriptions)",
    notes: [
      "razorpay | fake (13B-01, D-2). Default fake outside staging/production, razorpay there; production refuses fake.",
      "fake keeps subscriptions in the server process and enables POST /api/dev/billing-fake in the local tiers only.",
    ],
    example: "fake",
  },
  RAZORPAY_KEY_ID: {
    group: "Billing (SaaS subscriptions)",
    notes: ["Razorpay key id (rzp_test_... outside production, rzp_live_... in production). Set together with RAZORPAY_KEY_SECRET."],
    example: SET_IN_VERCEL,
  },
  RAZORPAY_KEY_SECRET: {
    group: "Billing (SaaS subscriptions)",
    notes: ["Razorpay key secret. Server only; mark it Sensitive in Vercel."],
    example: SET_IN_VERCEL,
  },
  RAZORPAY_WEBHOOK_SECRET: {
    group: "Billing (SaaS subscriptions)",
    notes: [
      "Webhook secret set in the Razorpay Dashboard (HMAC-SHA256 of the raw body). Unset: every webhook is refused.",
      `At least ${MIN_RAZORPAY_WEBHOOK_SECRET_LENGTH} characters in staging/production. Server only.`,
    ],
    example: SET_IN_VERCEL,
  },
  TEST_NOW: {
    group: "Billing (SaaS subscriptions)",
    notes: [
      "Billing clock override (ISO time, D-3) for development/test/e2e/ci only; refused in staging/production and compiled",
      "out of builds for those tiers. Leave unset.",
    ],
    example: "",
  },
  TURNSTILE_VERIFY_URL: {
    group: "Bot protection",
    notes: [
      `Siteverify URL; default ${TURNSTILE_VERIFY_PUBLIC_URL}. Settable only in test and e2e, and only as a loopback URL`,
      "(the e2e lane's fake siteverify). Leave unset everywhere else.",
    ],
    example: "",
  },
};

/** Names the platform sets; documented in `.env.example` as comments, never as assignments. */
export const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  NODE_ENV: "set by Next (development for next dev, production for next build/start); never set by hand",
  VERCEL_REGION: "set by Vercel at runtime; reported by /api/health as region (R-30)",
  VERCEL_GIT_COMMIT_SHA: "set by Vercel; reported by /api/health as release (R-26)",
  VERCEL_ENV: "set by Vercel; staging/production refuse anything but production (no preview with deploy secrets, 03-13)",
  VERCEL_GIT_COMMIT_REF: "set by Vercel; staging refuses any branch but main and feature/v2 (03-13)",
  VERCEL_DEPLOYMENT_ID: "set by Vercel; the deployment id (Next deploymentId, /api/session-status) unless NEXT_DEPLOYMENT_ID is set (06-06)",
};
