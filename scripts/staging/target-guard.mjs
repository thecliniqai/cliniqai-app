#!/usr/bin/env node
/**
 * Staging target guard (V2-03 03-08, P1-35a; rulings R-9, R-21; threat T-03-09).
 *
 * Every staging script and workflow step that talks to the hosted staging project checks its target here first. A
 * target is accepted only when it is the staging project named by `SUPABASE_PROJECT_REF_STAGING` (a GitHub
 * Environment variable, PO action E10):
 *   - Supabase API URL:  `https://<ref>.supabase.co` (bare origin, no credentials, no port, no path);
 *   - database URL:      `postgres(ql)://<user>:<password>@db.<ref>.supabase.co[:port]/<db>` (direct connection), or
 *                        `postgres(ql)://<role>.<ref>:<password>@aws-<n>-<region>.pooler.supabase.com[:port]/<db>`
 *                        (Supavisor session pooler: the ref is in the user name, not the host; GitHub-hosted runners
 *                        have no IPv6, so the PO will normally use this form).
 * Everything else is refused: a loopback or private host, any IP literal, `localhost`, another project's ref, an
 * unknown scheme, a missing or malformed ref. Problems name the rule and at most the host, never a password.
 *
 * 03-13 M-GUARD: the Supabase CLI parses `--db-url` with pgx, which applies URL query parameters (`host`, `port`,
 * `user`, `dbname`, `options`, `sslmode`, ...) on top of the authority, so `…@db.<ref>.supabase.co/postgres?host=<other>`
 * would connect elsewhere while the host check above passes. A database URL may therefore carry no query parameter
 * except `sslmode=require|verify-full` (once), no fragment, and a single-segment database name. Consumers pass the CLI
 * {@link canonicalDbUrl}: the URL re-serialised from the checked parts with TLS required (`sslmode=require` unless
 * `verify-full` was given), never the raw secret.
 *
 * CLI (used by staging.yml / drift.yml):
 *   node scripts/staging/target-guard.mjs --var <ENV_NAME> [--mask | --print-db-url [--no-password] | --print-pgpassword]
 * reads the URL from the named environment variable and the ref from `SUPABASE_PROJECT_REF_STAGING`. `--mask` makes
 * a GitHub Actions runner mask the database password in every later log line of the job (`::add-mask::`), on top of
 * the masking GitHub already applies to the whole secret. `--print-db-url` prints only the canonical database URL on
 * stdout (status lines go to stderr) for `DB_URL="$(…)"` in the step that runs the CLI.
 * V2-04 04-00 (review A L-7, R-47): `--print-db-url --no-password` prints that URL **without** the password and
 * `--print-pgpassword` prints only the (percent-decoded) password, for `PGPASSWORD="$(…)"; export PGPASSWORD`: the
 * Supabase CLI's driver (pgx) takes the password from `PGPASSWORD` when the URL has none (proved on the local stack,
 * `.planning/phases/04-jobs-reliability/evidence/04-00/l7-cli-pgpassword.txt`), so no password sits in any process's
 * argv (`/proc/<pid>/cmdline`). `scripts/ci/workflow-policy.mjs` refuses `--print-db-url` without `--no-password` in a
 * staging workflow.
 *
 * Environments plan C3 (PO decision 2026-12-21): the same guard serves the three hosted projects. `--env
 * <staging|production|demo>` (default `staging`) picks the ref variable (`SUPABASE_PROJECT_REF_STAGING`,
 * `SUPABASE_PROJECT_REF_PRODUCTION`, `SUPABASE_PROJECT_REF_DEMO`). The target ref must differ from every other
 * environment's ref variable that is set; for `production` and `demo` both other refs must be set (fail closed: the
 * operator has to know them, and a copy-paste of either is refused). On a GitHub Actions runner the job's ref must be the
 * environment's branch: `refs/heads/main` for all three, and `refs/heads/feature/v2` for staging only, until that branch is
 * deleted (PO 2026-12-25). A `schedule` event is refused for production and demo even on main (they are started by hand),
 * with one exception: the scheduled demo reset, which runs on the default branch (main or feature/v2), may use the demo
 * guard to check or mask a URL, never `--print-db-url` / `--print-pgpassword` (the migration path).
 * Exit 0 = accepted, 1 = refused, 2 = usage.
 */
import { pathToFileURL } from "node:url";

export const REF_VAR = "SUPABASE_PROJECT_REF_STAGING";
/** C3: the ref variable of each hosted environment. */
export const REF_VARS = Object.freeze({
  staging: "SUPABASE_PROJECT_REF_STAGING",
  production: "SUPABASE_PROJECT_REF_PRODUCTION",
  demo: "SUPABASE_PROJECT_REF_DEMO",
});
export const ENVIRONMENTS = Object.freeze(Object.keys(REF_VARS));
/** C3 + PO decisions 2026-12-21 and 2026-12-25: the only refs each environment's hosted jobs run from. */
export const ENV_GIT_REFS = Object.freeze({
  staging: Object.freeze(["refs/heads/main", "refs/heads/feature/v2"]),
  production: Object.freeze(["refs/heads/main"]),
  demo: Object.freeze(["refs/heads/main"]),
});
/** The scheduled demo reset runs on the default branch (feature/v2 until the PO changes it); see {@link gitRefProblem}. */
export const DEMO_SCHEDULE_REFS = Object.freeze(["refs/heads/main", "refs/heads/feature/v2"]);
export const PROJECT_REF = /^[a-z0-9]{20}$/;
const POOLER_HOST = /^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/;
const DB_SCHEMES = new Set(["postgres:", "postgresql:"]);
const LOCAL_NAMES = new Set(["localhost", "localhost.localdomain", "host.docker.internal", "kubernetes.docker.internal"]);
/** 03-13 M-GUARD: the only query parameter a staging database URL may carry, and its accepted values (TLS required). */
export const DB_URL_SSLMODES = new Set(["require", "verify-full"]);
const DB_NAME_PATH = /^\/[A-Za-z0-9_-]*$/;

/** IPv4/IPv6 literal (the WHATWG URL parser normalises IPv4 forms such as `0x7f.1` and `2130706433`). */
function isIpLiteral(hostname) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("[");
}

function isLocalName(hostname) {
  return (
    LOCAL_NAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    !hostname.includes(".")
  );
}

/**
 * C3: problems with the other environments' refs for a target of `environment` with ref `ref`. Every other ref that is
 * set must be well formed and differ from the target's; for production and demo both must be set.
 * @param {string} environment
 * @param {string | undefined} ref
 * @param {Record<string, string | undefined>} vars
 * @returns {string[]}
 */
export function otherRefProblems(environment, ref, vars) {
  const problems = [];
  for (const [other, name] of Object.entries(REF_VARS)) {
    if (other === environment) continue;
    const value = vars[name];
    const set = typeof value === "string" && value !== "";
    if (!set) {
      if (environment !== "staging") problems.push(`${name} must be set so the ${environment} target can be checked against the ${other} project`);
      continue;
    }
    if (!PROJECT_REF.test(value)) problems.push(`${name} must be a 20-character project ref ([a-z0-9])`);
    else if (value === ref) problems.push(`the ${environment} ref equals ${name}: the target is the ${other.toUpperCase()} project`);
  }
  return problems;
}

/**
 * C3: on a GitHub Actions runner, the problem with the job's ref for `environment`, or null. Off Actions (a PO's
 * machine, a unit test) there is no ref to check.
 * @param {string} environment
 * @param {Record<string, string | undefined>} vars
 * @param {{ write?: boolean }} [options] `write`: the caller prints a URL or password for a CLI (the migration path).
 * @returns {string | null}
 */
export function gitRefProblem(environment, vars, { write = false } = {}) {
  if (vars.GITHUB_ACTIONS !== "true") return null;
  const expected = ENV_GIT_REFS[environment];
  const actual = vars.GITHUB_REF ?? "";
  if (environment !== "staging" && vars.GITHUB_EVENT_NAME === "schedule") {
    if (environment === "demo" && DEMO_SCHEDULE_REFS.includes(actual) && !write) return null;
    if (expected.includes(actual)) return `${environment} jobs are started by hand, never by a schedule`;
  }
  if (expected.includes(actual)) return null;
  return `${environment} jobs run from ${expected.join(" or ")} only (this job runs from ${actual || "an unknown ref"})`;
}

/**
 * Problems with `value` as a target of `environment` (default staging) for project `ref`. Empty array = accepted.
 * The other environments' refs are checked by {@link otherRefProblems} (CLI and {@link targetProblems}).
 * @param {{ url: string | undefined, ref: string | undefined, kind?: "api" | "db" | "any", environment?: string }} input
 * @returns {string[]}
 */
export function stagingTargetProblems({ url, ref, kind = "any", environment = "staging" }) {
  const problems = [];
  const refVar = REF_VARS[environment];
  if (!refVar) return [`unknown environment "${environment}" (one of ${ENVIRONMENTS.join(", ")})`];
  const label = environment;
  if (typeof ref !== "string" || !PROJECT_REF.test(ref)) {
    problems.push(`${refVar} must be a 20-character project ref ([a-z0-9])`);
  }
  if (typeof url !== "string" || url.trim() === "") {
    problems.push("the target URL is not set");
    return problems;
  }
  let u;
  try {
    u = new URL(url);
  } catch {
    problems.push("the target is not a URL");
    return problems;
  }
  const host = u.hostname.toLowerCase();
  if (isIpLiteral(host)) problems.push(`the target host is an IP address (${host}); ${label} is addressed by name only`);
  else if (isLocalName(host)) problems.push(`the target host "${host}" is loopback or local; ${label} scripts never run against a local stack`);
  if (problems.length) return problems;

  const isDb = DB_SCHEMES.has(u.protocol);
  const isApi = u.protocol === "https:";
  if (!isDb && !isApi) return [`the target scheme ${u.protocol} is neither https: (API) nor postgres(ql): (database)`];
  if (kind === "api" && !isApi) return ["an API target must be an https URL"];
  if (kind === "db" && !isDb) return ["a database target must be a postgres:// or postgresql:// URL"];

  if (isApi) {
    if (host !== `${ref}.supabase.co`) problems.push(`the API host "${host}" is not the ${label} project (${ref}.supabase.co)`);
    if (u.username || u.password) problems.push("an API URL must not carry credentials");
    if (u.port) problems.push("an API URL must not name a port");
    if (u.pathname !== "/" || u.search || u.hash) problems.push("an API URL must be a bare origin");
    return problems;
  }

  const user = decodeURIComponent(u.username);
  if (!u.password) problems.push("the database URL carries no password");
  // pgx applies query parameters over the authority (host, user, port, dbname, options, sslmode=disable, ...).
  const params = [...new URLSearchParams(u.search).keys()];
  const extra = [...new Set(params.filter((k) => k !== "sslmode"))].sort();
  if (extra.length) problems.push(`the database URL carries query parameters other than sslmode (${extra.join(", ")}); they would override the checked target`);
  const sslmodes = new URLSearchParams(u.search).getAll("sslmode");
  if (sslmodes.length > 1) problems.push("the database URL names sslmode more than once");
  else if (sslmodes.length === 1 && !DB_URL_SSLMODES.has(sslmodes[0])) {
    problems.push(`the database URL's sslmode must be ${[...DB_URL_SSLMODES].join(" or ")} (TLS is required)`);
  }
  if (u.hash) problems.push("the database URL must not carry a fragment");
  if (!DB_NAME_PATH.test(u.pathname)) problems.push("the database URL's path must be a single database name");
  if (host === `db.${ref}.supabase.co`) return problems;
  if (POOLER_HOST.test(host)) {
    if (!user.endsWith(`.${ref}`)) problems.push(`the pooler user name does not end in ".${ref}" (the ${label} project)`);
    return problems;
  }
  problems.push(`the database host "${host}" is neither db.${ref}.supabase.co nor a Supabase pooler host`);
  return problems;
}

/** The read-only role every `*_RO` URL must use (docs/runbooks/staging.md §3, production-bootstrap.sql block 4). */
export const READ_ONLY_ROLE = "clinicos_drift_ro";

/**
 * C4 review (L4): a `*_RO` variable holds the read-only role's URL, never the owner's: reviewer-free Environments
 * (`*-readonly`, `demo-reset`) get only these. Direct user `clinicos_drift_ro`, pooler user `clinicos_drift_ro.<ref>`.
 * @returns {string[]}
 */
export function readOnlyUserProblems(urlVar, url, ref) {
  if (!/_RO$/.test(urlVar ?? "") || typeof url !== "string" || url === "") return [];
  let user;
  try {
    user = decodeURIComponent(new URL(url).username);
  } catch {
    return [];
  }
  if (user === READ_ONLY_ROLE || user === `${READ_ONLY_ROLE}.${ref}`) return [];
  return [`${urlVar} must connect as the read-only role ${READ_ONLY_ROLE} (it is given to jobs without a reviewer)`];
}

/**
 * C3: every problem with a target of `environment`: the URL ({@link stagingTargetProblems}), the other environments'
 * refs ({@link otherRefProblems}) and, on a runner, the job's ref ({@link gitRefProblem}).
 * @param {{ environment?: string, urlVar: string, vars: Record<string, string | undefined>, kind?: "api" | "db" | "any", write?: boolean }} input
 * @returns {string[]}
 */
export function targetProblems({ environment = "staging", urlVar, vars, kind = "any", write = false }) {
  const refVar = REF_VARS[environment];
  if (!refVar) return [`unknown environment "${environment}" (one of ${ENVIRONMENTS.join(", ")})`];
  const ref = vars[refVar];
  const problems = stagingTargetProblems({ url: vars[urlVar], ref, kind, environment });
  problems.push(...readOnlyUserProblems(urlVar, vars[urlVar], ref));
  problems.push(...otherRefProblems(environment, ref, vars));
  const refProblem = gitRefProblem(environment, vars, { write });
  if (refProblem) problems.push(refProblem);
  return problems;
}

/**
 * The database URL re-serialised from its checked parts (scheme, user, password, host, port, database) with TLS
 * required: `?sslmode=require`, or `verify-full` when the URL asked for it. Call only on a URL that
 * {@link stagingTargetProblems} accepted; throws on anything that is not a postgres URL. `{ password: false }` (04-00
 * L-7) leaves the password out; the caller hands it over as `PGPASSWORD` instead.
 * @param {string} url
 * @param {{ password?: boolean }} [options]
 * @returns {string}
 */
export function canonicalDbUrl(url, { password = true } = {}) {
  const u = new URL(url);
  if (!DB_SCHEMES.has(u.protocol)) throw new Error("canonicalDbUrl: not a postgres:// or postgresql:// URL");
  const sslmode = new URLSearchParams(u.search).get("sslmode") === "verify-full" ? "verify-full" : "require";
  const auth = password && u.password ? `${u.username}:${u.password}` : u.username;
  return `${u.protocol}//${auth}@${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname || "/"}?sslmode=${sslmode}`;
}

/** The decoded password of a database URL, or null. */
export function urlPassword(url) {
  try {
    const u = new URL(url);
    return u.password ? decodeURIComponent(u.password) : null;
  } catch {
    return null;
  }
}

/** Replaces every occurrence of the URL and its password (raw and decoded) in `text`. */
export function redactUrl(text, url) {
  if (typeof url !== "string" || url === "") return text;
  let out = text.split(url).join("<staging-url>");
  try {
    const u = new URL(url);
    for (const secret of new Set([u.password, decodeURIComponent(u.password)])) {
      if (secret) out = out.split(secret).join("***");
    }
  } catch {
    // not a URL: the whole-string replacement above is all that applies
  }
  return out;
}

const USAGE =
  "usage: node scripts/staging/target-guard.mjs [--env staging|production|demo] --var <ENV_NAME> [--mask | --print-db-url [--no-password] | --print-pgpassword]";
const KNOWN_FLAGS = new Set(["--env", "--var", "--mask", "--print-db-url", "--no-password", "--print-pgpassword"]);

export function main(argv, env) {
  const i = argv.indexOf("--var");
  const name = i > -1 ? argv[i + 1] : undefined;
  const e = argv.indexOf("--env");
  const environment = e > -1 ? argv[e + 1] : "staging";
  const printDbUrl = argv.includes("--print-db-url");
  const noPassword = argv.includes("--no-password");
  const printPassword = argv.includes("--print-pgpassword");
  const modes = [argv.includes("--mask"), printDbUrl, printPassword].filter(Boolean).length;
  const unknown = argv.filter((a, idx) => idx !== i + 1 && (e === -1 || idx !== e + 1) && !KNOWN_FLAGS.has(a));
  const repeated = argv.filter((a) => a === "--var" || a === "--env").length !== (i > -1 ? 1 : 0) + (e > -1 ? 1 : 0);
  if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name) || !ENVIRONMENTS.includes(environment) || modes > 1 || (noPassword && !printDbUrl) || unknown.length || repeated) {
    console.error(USAGE);
    return 2;
  }
  const refVar = REF_VARS[environment];
  const url = env[name];
  const write = printDbUrl || printPassword;
  const problems = targetProblems({ environment, urlVar: name, vars: env, kind: write ? "db" : "any", write });
  if (problems.length) {
    for (const p of problems) console.error(`target-guard: REFUSED ${name}: ${p}`);
    return 1;
  }
  if (printDbUrl) {
    // stdout carries only the URL (captured by `DB_URL="$(…)"`, never echoed); the status line goes to stderr.
    console.error(
      `target-guard: OK ${name} is the ${environment} project ${env[refVar]} (${new URL(url).hostname}); TLS required${noPassword ? "; password left out (PGPASSWORD)" : ""}`,
    );
    process.stdout.write(`${canonicalDbUrl(url, { password: !noPassword })}\n`);
    return 0;
  }
  if (printPassword) {
    // 04-00 L-7: stdout carries only the password (captured by `PGPASSWORD="$(…)"`, never echoed).
    const pw = urlPassword(url);
    if (!pw) {
      console.error(`target-guard: REFUSED ${name}: the database URL carries no password`);
      return 1;
    }
    console.error(`target-guard: OK ${name} is the ${environment} project ${env[refVar]} (${new URL(url).hostname}); password for PGPASSWORD`);
    process.stdout.write(pw);
    return 0;
  }
  if (argv.includes("--mask") && env.GITHUB_ACTIONS === "true") {
    const pw = urlPassword(url);
    if (pw) {
      console.log(`::add-mask::${pw}`);
      const raw = new URL(url).password;
      if (raw !== pw) console.log(`::add-mask::${raw}`);
    }
  }
  console.log(`target-guard: OK ${name} is the ${environment} project ${env[refVar]} (${new URL(url).hostname})`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main(process.argv.slice(2), process.env));
}
