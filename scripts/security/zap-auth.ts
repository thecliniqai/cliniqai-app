/**
 * Sessions for the authenticated ZAP baselines (V2-14 14-02 step 2, plan D-1; 14-NOTES F-2). Run by scripts/security/zap-local.mjs `--auth`
 * through `node --import tsx`; LOCAL STACK AND LOCAL E2E SERVER ONLY.
 *
 *   login   --dir <dir>          marks the run (tests/setup/teardown.ts `startRun`), seeds the security world (tests/fixtures/security-seed.ts:
 *                                two clinics, every role), signs clinic A's receptionist and owner in with their password exactly as the
 *                                browser client does (@supabase/ssr, the app's cookie names and encoding), checks each session opens /today
 *                                on the e2e server, and writes per role a ZAP config file whose replacer rule sends that Cookie header on
 *                                every request (`<dir>/<role>.prop`), plus `<dir>/run.json` (the run marker; no secrets).
 *   check   --dir <dir> --role r  the role's session still opens /today (after the scan: the spider did not sign it out).
 *   cleanup --dir <dir>          removes everything the run created (`teardownRun`, with its cross-tenant leak check), releases the run
 *                                lock (held by the parent zap-local.mjs process for the whole scan) and deletes the session files.
 *
 * Refuses unless the test env guard passes (loopback Supabase, local keys, offline providers) and the e2e server is loopback. Passwords and
 * cookies are never printed; the session files live only in the scan's work dir and are deleted by `cleanup`. Synthetic data only.
 */
import fs from "node:fs";
import path from "node:path";
import { createServerClient } from "@supabase/ssr";

const ROOT = path.resolve(__dirname, "../..");
const ROLES = ["receptionist", "owner"] as const;
type Role = (typeof ROLES)[number];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
}

function fail(message: string): never {
  console.error(`zap-auth: ${message}`);
  process.exit(2);
}

async function guardedEnv() {
  const env = await import("../../tests/setup/test-env");
  env.loadTestEnv(ROOT);
  env.loadLocalStackKeys(ROOT);
  env.assertLocalTestEnv();
  const app = await import("../../tests/e2e/support/app-env");
  if (app.E2E_HOST !== "127.0.0.1") fail("the e2e server must be loopback");
  return { baseUrl: app.E2E_BASE_URL };
}

/** Java properties value: backslash first, then the characters ZAP's configuration would read as separators. */
function propValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/\n/g, "");
}

/** ZAP `-configfile`: one replacer rule that sets the request's Cookie header (manual authentication, ZAP's documented approach). */
function replacerConfig(role: Role, cookieHeader: string): string {
  return [
    `replacer.full_list(0).description=clinicos-${role}-session`,
    "replacer.full_list(0).enabled=true",
    "replacer.full_list(0).matchtype=REQ_HEADER",
    "replacer.full_list(0).matchstr=Cookie",
    "replacer.full_list(0).regex=false",
    `replacer.full_list(0).replacement=${propValue(cookieHeader)}`,
    "",
  ].join("\n");
}

/** A password sign-in through @supabase/ssr with an in-memory cookie jar: the cookies the app's own clients read. */
async function sessionCookies(email: string, password: string): Promise<string> {
  const { publicEnv } = await import("../../lib/env");
  const jar = new Map<string, string>();
  const client = createServerClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const { name, value } of cookies) {
          if (value) jar.set(name, value);
          else jar.delete(name);
        }
      },
    },
  });
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) fail(`sign-in failed (${error.code ?? error.status ?? "error"})`);
  if (jar.size === 0) fail("sign-in set no cookie");
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** True when the session opens a signed-in page (200, not a redirect to /login). */
async function opensToday(baseUrl: string, cookieHeader: string): Promise<boolean> {
  const res = await fetch(`${baseUrl}/today`, { headers: { cookie: cookieHeader, connection: "close" }, redirect: "manual" }); // nosemgrep: typescript.react.security.react-insecure-request.react-insecure-request -- the loopback e2e server (plain http by design)
  await res.arrayBuffer();
  return res.status === 200;
}

function cookieOf(dir: string, role: Role): string {
  const text = fs.readFileSync(path.join(dir, `${role}.prop`), "utf8");
  const line = text.split("\n").find((l) => l.startsWith("replacer.full_list(0).replacement="));
  if (!line) fail(`no session for ${role}`);
  return line.slice("replacer.full_list(0).replacement=".length).replace(/\\,/g, ",").replace(/\\\\/g, "\\");
}

async function login(dir: string): Promise<void> {
  const { baseUrl } = await guardedEnv();
  const { startRun } = await import("../../tests/setup/teardown");
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const marker = await startRun(ROOT);
  // The run lock is held for the whole scan by the parent (zap-local.mjs), not by this short-lived process: a lock whose pid is dead
  // would be taken over by another run mid-scan.
  fs.writeFileSync(marker.lockFile, String(process.ppid));
  fs.writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(marker)}\n`);
  const { seedSecurityWorld } = await import("../../tests/fixtures/security-seed");
  const world = await seedSecurityWorld();
  const clinic = world.clinics[0];
  for (const role of ROLES) {
    const cookie = await sessionCookies(clinic.users[role].userEmail, world.password);
    if (!(await opensToday(baseUrl, cookie))) fail(`the ${role} session does not open /today on ${baseUrl}`);
    // Readable by the ZAP container's own user (the work dir is mounted into it); deleted by `cleanup`.
    fs.writeFileSync(path.join(dir, `${role}.prop`), replacerConfig(role, cookie), { mode: 0o644 });
    console.log(`zap-auth: ${role} signed in (clinic A); session opens /today`);
  }
}

async function check(dir: string, role: Role): Promise<void> {
  const { baseUrl } = await guardedEnv();
  if (!(await opensToday(baseUrl, cookieOf(dir, role)))) fail(`the ${role} session no longer opens /today (signed out during the scan?)`);
  console.log(`zap-auth: ${role} session still live after the scan`);
}

async function cleanup(dir: string): Promise<void> {
  await guardedEnv();
  const runFile = path.join(dir, "run.json");
  try {
    if (fs.existsSync(runFile)) {
      const { teardownRun } = await import("../../tests/setup/teardown");
      const marker = JSON.parse(fs.readFileSync(runFile, "utf8")) as { startedAt: string; preexistingFiles: string[]; lockFile: string };
      try {
        const report = await teardownRun(ROOT, marker);
        console.log(`zap-auth: removed run data: ${report.tenants} tenant(s), ${report.users} auth user(s)`);
      } finally {
        // The lock holder is the parent (see login).
        try {
          if (Number(fs.readFileSync(marker.lockFile, "utf8")) === process.ppid) fs.rmSync(marker.lockFile, { force: true });
        } catch {
          // already gone
        }
      }
    }
  } finally {
    for (const f of [...ROLES.map((r) => `${r}.prop`), "run.json"]) fs.rmSync(path.join(dir, f), { force: true });
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const dir = arg("--dir");
  if (!dir) fail("usage: zap-auth.ts <login|check|cleanup> --dir <dir> [--role receptionist|owner]");
  const abs = path.resolve(ROOT, dir);
  if (command === "login") return login(abs);
  if (command === "cleanup") return cleanup(abs);
  if (command === "check") {
    const role = arg("--role") as Role;
    if (!ROLES.includes(role)) fail("--role must be receptionist or owner");
    return check(abs, role);
  }
  fail(`unknown command ${command}`);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
