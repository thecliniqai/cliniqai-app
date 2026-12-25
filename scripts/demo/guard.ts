/**
 * CLQ-20: the demo seed's target guard. Pure (arguments + environment in, a decision out), so every refusal is unit
 * tested without a database. `scripts/seed-demo.ts` calls it before it creates any client.
 *
 * A run is accepted only on one of two targets:
 *   - local: no `--demo-project-ref`. The target is the local Supabase stack of this checkout (lane offset aware); the
 *     caller then runs the test lane's own loopback guard (`assertLocalTestEnv`), which refuses any non-loopback URL and
 *     any real-credential variable.
 *   - demo:  `--demo-project-ref=<ref>`, and `DEMO_SUPABASE_URL` is exactly `https://<ref>.supabase.co`, the keys are hosted
 *     keys, and `SUPABASE_PROJECT_REF_STAGING` and `SUPABASE_PROJECT_REF_PRODUCTION` are both set and differ from the
 *     demo ref (so the operator has to know them, and a copy-paste of either is refused). The seed then also refuses a
 *     database that holds any clinic that is not a demo clinic (`load.ts` `foreignTenantCount`), and a database with no
 *     demo clinic at all unless `--first-run` is given (so a scheduled reset can never seed a fresh, empty project such
 *     as a new production database). `--demo-project-ref` must also equal `DEMO_PROJECT_REF`.
 * On both targets it refuses when `APP_ENV` says staging or production, and when any live provider is configured:
 * a real messaging provider, a real email provider, a live Razorpay key, or the credential of any of them. On the demo
 * target the messaging and email providers must be stated explicitly as offline (fail closed).
 */

export type Env = Record<string, string | undefined>;

export const PROJECT_REF = /^[a-z0-9]{20}$/;
export const STAGING_REF_VAR = "SUPABASE_PROJECT_REF_STAGING";
export const PRODUCTION_REF_VAR = "SUPABASE_PROJECT_REF_PRODUCTION";

/** Messaging providers that send nothing (`lib/env.ts` MESSAGING_PROVIDERS). */
export const OFFLINE_MESSAGING = ["dev", "disabled", "sink"] as const;
/** Email providers that deliver nothing outside the machine. */
export const OFFLINE_EMAIL = ["disabled", "mailpit"] as const;
/** Credentials of live providers: their mere presence means the shell carries live config. */
export const LIVE_CREDENTIALS = [
  "MSG91_AUTH_KEY",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_ACCOUNT_SID",
  "GUPSHUP_API_KEY",
  "RESEND_API_KEY",
  "SES_ACCESS_KEY_ID",
  "SES_SECRET_ACCESS_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
] as const;
/** The only APP_ENV values a demo seed shell may carry (unset included). */
export const SEED_APP_ENVS = ["", "development", "test", "demo"] as const;

export interface DemoArgs {
  reset: boolean;
  wipeOnly: boolean;
  demoProjectRef: string | null;
  credentialsFile: string | null;
  seed: string | null;
  /** The very first seed of an empty demo database (required then; refused once demo clinics exist). */
  firstRun: boolean;
  /** Write the credentials file from DEMO_PASSWORD_SECRET and stop; no database is contacted. */
  credentialsOnly: boolean;
}

export interface GuardDecision {
  target: "local" | "demo" | null;
  problems: string[];
}

export function parseDemoArgs(argv: string[]): { args: DemoArgs; problems: string[] } {
  const args: DemoArgs = { reset: false, wipeOnly: false, demoProjectRef: null, credentialsFile: null, seed: null, firstRun: false, credentialsOnly: false };
  const problems: string[] = [];
  for (const raw of argv) {
    const [flag, ...rest] = raw.split("=");
    const value = rest.join("=");
    if (flag === "--reset" && rest.length === 0) args.reset = true;
    else if (flag === "--wipe-only" && rest.length === 0) args.wipeOnly = true;
    else if (flag === "--credentials-only" && rest.length === 0) args.credentialsOnly = true;
    else if (flag === "--first-run" && rest.length === 0) args.firstRun = true;
    else if (flag === "--demo-project-ref" && value) args.demoProjectRef = value;
    else if (flag === "--credentials-file" && value) args.credentialsFile = value;
    else if (flag === "--seed" && value) args.seed = value;
    else problems.push(`unknown or malformed argument: ${flag}`);
  }
  if (args.reset && args.wipeOnly) problems.push("--reset and --wipe-only are exclusive");
  if (args.credentialsOnly && (args.reset || args.wipeOnly)) problems.push("--credentials-only does not seed or wipe");
  return { args, problems };
}

function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

/** Problems common to both targets: the tier and every live provider. */
export function liveProviderProblems(env: Env, target: "local" | "demo"): string[] {
  const problems: string[] = [];
  const appEnv = (env.APP_ENV ?? "").trim().toLowerCase();
  if (!(SEED_APP_ENVS as readonly string[]).includes(appEnv)) {
    problems.push(`APP_ENV is "${appEnv}": the demo seed never runs in a staging or production environment (allowed: unset, development, test, demo)`);
  }
  if ((env.VERCEL_ENV ?? "") === "production" && target === "local") problems.push("VERCEL_ENV=production on a local run");

  const messaging = env.MESSAGING_PROVIDER;
  if (messaging !== undefined && messaging !== "" && !(OFFLINE_MESSAGING as readonly string[]).includes(messaging)) {
    problems.push(`MESSAGING_PROVIDER is "${messaging}", a live provider (demo needs sink or disabled)`);
  } else if (target === "demo" && !(messaging === "sink" || messaging === "disabled")) {
    problems.push("MESSAGING_PROVIDER must be set to sink or disabled for a demo run (state the demo's provider explicitly)");
  }
  const email = env.EMAIL_PROVIDER;
  if (email !== undefined && email !== "" && !(OFFLINE_EMAIL as readonly string[]).includes(email)) {
    problems.push(`EMAIL_PROVIDER is "${email}", a live provider (demo needs disabled)`);
  } else if (target === "demo" && email !== "disabled") {
    problems.push("EMAIL_PROVIDER must be set to disabled for a demo run");
  }
  const rzp = env.RAZORPAY_KEY_ID ?? "";
  if (rzp !== "" && !rzp.startsWith("rzp_test_")) problems.push("RAZORPAY_KEY_ID is not a test-mode key (rzp_test_...)");
  if ((env.RAZORPAY_KEY_SECRET ?? "") !== "" && !rzp.startsWith("rzp_test_")) problems.push("RAZORPAY_KEY_SECRET is set without a test-mode RAZORPAY_KEY_ID");
  for (const name of LIVE_CREDENTIALS) {
    const v = env[name];
    if (v !== undefined && v !== "" && v !== "x" && !v.endsWith("-not-real")) problems.push(`${name} is set: a live provider credential is present`);
  }
  return problems;
}

/** The decision for these arguments and this environment. `target` is null whenever there is a problem. */
export function demoTargetDecision(args: DemoArgs, env: Env): GuardDecision {
  const problems: string[] = [];
  if (args.demoProjectRef === null) {
    // Local: the URL is the checkout's own stack, filled by the test-env loader; if the shell already names one, it must be loopback.
    for (const key of ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL", "DEMO_SUPABASE_URL"]) {
      const v = env[key];
      if (v !== undefined && v !== "" && !isLoopbackUrl(v)) problems.push(`${key} is not a loopback URL; a hosted target needs --demo-project-ref`);
    }
    problems.push(...liveProviderProblems(env, "local"));
    return { target: problems.length ? null : "local", problems };
  }

  const ref = args.demoProjectRef;
  if (!PROJECT_REF.test(ref)) problems.push("--demo-project-ref must be a 20-character project ref ([a-z0-9])");
  const staging = env[STAGING_REF_VAR] ?? "";
  const production = env[PRODUCTION_REF_VAR] ?? "";
  if (!PROJECT_REF.test(staging)) problems.push(`${STAGING_REF_VAR} must be set (20-character ref) so the demo ref can be checked against it`);
  if (!PROJECT_REF.test(production)) problems.push(`${PRODUCTION_REF_VAR} must be set (20-character ref) so the demo ref can be checked against it`);
  if (ref === staging) problems.push("--demo-project-ref is the STAGING project");
  if (ref === production) problems.push("--demo-project-ref is the PRODUCTION project");
  if ((env.DEMO_PROJECT_REF ?? "") !== ref) problems.push("--demo-project-ref must equal DEMO_PROJECT_REF (the demo environment's own variable)");
  const url = env.DEMO_SUPABASE_URL ?? "";
  if (url !== `https://${ref}.supabase.co`) problems.push("DEMO_SUPABASE_URL must be exactly https://<demo-project-ref>.supabase.co");
  for (const key of ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_URL"]) {
    const v = env[key];
    if (v && v !== url) problems.push(`${key} is set to another target; unset it for a demo run`);
  }
  if (!(env.DEMO_SECRET_KEY ?? "").startsWith("sb_secret_")) problems.push("DEMO_SECRET_KEY must be the demo project's secret key (sb_secret_...)");
  if (!(env.DEMO_PUBLISHABLE_KEY ?? "").startsWith("sb_publishable_")) problems.push("DEMO_PUBLISHABLE_KEY must be the demo project's publishable key (sb_publishable_...)");
  problems.push(...liveProviderProblems(env, "demo"));
  // Environments plan C4 review (L5): on a GitHub runner the hosted demo is written from main only, or by the daily
  // scheduled reset (which runs on the default branch, main or feature/v2, and checks out demo's own release), never a first
  // seed from a schedule.
  if (env.GITHUB_ACTIONS === "true") {
    const gitRef = env.GITHUB_REF ?? "";
    const allowed =
      env.GITHUB_EVENT_NAME === "schedule"
        ? (gitRef === "refs/heads/main" || gitRef === "refs/heads/feature/v2") && args.reset && !args.firstRun
        : gitRef === "refs/heads/main";
    if (!allowed) problems.push(`a hosted demo run on a runner needs GITHUB_REF refs/heads/main (a schedule may only reset, from the default branch); this job runs from ${gitRef || "an unknown ref"}`);
  }
  return { target: problems.length ? null : "demo", problems };
}

/**
 * What a seed run does with what the target already holds. On the hosted demo a database without demo clinics is seeded
 * only with --first-run (an empty project could be a new production database), and --first-run never touches existing
 * clinics. A reset that stopped after deleting the clinics can leave demo logins behind: --first-run removes those first,
 * otherwise neither flag could repair the demo.
 */
export function seedPlan(
  target: "local" | "demo",
  args: Pick<DemoArgs, "reset" | "wipeOnly" | "firstRun">,
  existing: { clinics: number; logins: number },
  label: string,
): { wipe: boolean; seed: boolean; refusal: string | null } {
  const refuse = (refusal: string) => ({ wipe: false, seed: false, refusal });
  if (target === "demo") {
    if (existing.clinics === 0 && !args.firstRun) return refuse(`REFUSED: ${label} holds no demo clinic; the very first seed of a demo database needs --first-run.`);
    if (existing.clinics > 0 && args.firstRun) return refuse("REFUSED: --first-run on a database that already holds demo clinics.");
    if (args.firstRun && !args.wipeOnly) return { wipe: existing.logins > 0, seed: true, refusal: null };
  }
  if (args.wipeOnly || args.reset) return { wipe: true, seed: !args.wipeOnly, refusal: null };
  if (existing.clinics > 0 || existing.logins > 0) return refuse(`demo clinics already exist on ${label}; run with --reset to rebuild them.`);
  return { wipe: false, seed: true, refusal: null };
}
