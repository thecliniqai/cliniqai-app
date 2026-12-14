/**
 * CLQ-20: the demo environment's seed and reset. Builds three synthetic General Physician clinics with ~6 months of
 * history and a live today (scripts/demo/*), on the local stack or on the demo Supabase project only.
 *
 *   npx tsx scripts/seed-demo.ts                       seed the local stack (refuses if demo clinics already exist)
 *   npx tsx scripts/seed-demo.ts --reset               wipe the demo clinics and logins, then seed again
 *   npx tsx scripts/seed-demo.ts --wipe-only           wipe the demo clinics and logins only
 *   npx tsx scripts/seed-demo.ts --reset --demo-project-ref=<ref>    the hosted demo project (see docs/runbooks/demo.md);
 *                                                                    its very first seed: --first-run instead of --reset
 *   npx tsx scripts/seed-demo.ts --credentials-only [--demo-project-ref=<ref>]   write the logins file from DEMO_PASSWORD_SECRET
 *   options: --seed=<text> (default clinicos-demo-v1), --credentials-file=<path outside the repo>
 *
 * Guard (scripts/demo/guard.ts, before any client exists): loopback only, or `--demo-project-ref` that matches
 * DEMO_SUPABASE_URL and is neither the staging nor the production ref; never with APP_ENV staging/production; never
 * with a live messaging, email or payment provider configured. On the demo project it also refuses a database that holds
 * any clinic that is not a demo clinic. Only demo clinics (owner login in `*.demo.example.test`) are ever deleted.
 *
 * Logins: one per staff member per clinic. Passwords are derived from DEMO_PASSWORD_SECRET when it is set (stable
 * across daily resets; at least 32 characters), else reused from the credentials file, else generated. They are
 * written only to the credentials file (mode 600, directory 700, outside the repository) and never printed.
 */
import path from "node:path";
import { assertLocalTestEnv, loadLocalStackKeys, loadTestEnv } from "../tests/setup/test-env";
import { CLINICS } from "./demo/clinics";
import { credentialsPath, passwordsFor, writeCredentials } from "./demo/credentials";
import { generateDemoPlans, planCounts } from "./demo/generate";
import { demoTargetDecision, parseDemoArgs, PROJECT_REF } from "./demo/guard";
import { adminClient, demoLogins, findDemoTenants, foreignTenantCount, seedDemo, wipeDemo, type Target } from "./demo/load";

const TAG = "[seed:demo]";
const ROOT = path.resolve(__dirname, "..");
const DEFAULT_SEED = "clinicos-demo-v1";

function log(line: string): void {
  console.log(`${TAG} ${line}`);
}

async function main(): Promise<number> {
  const { args, problems: argProblems } = parseDemoArgs(process.argv.slice(2));
  if (argProblems.length) {
    for (const p of argProblems) console.error(`${TAG} ${p}`);
    return 2;
  }
  if (args.credentialsOnly) {
    // The logins of a hosted demo from the shared secret, for the password manager; no database is contacted.
    if (!process.env.DEMO_PASSWORD_SECRET) {
      console.error(`${TAG} --credentials-only needs DEMO_PASSWORD_SECRET`);
      return 2;
    }
    if (args.demoProjectRef !== null && !PROJECT_REF.test(args.demoProjectRef)) {
      console.error(`${TAG} --demo-project-ref must be a 20-character project ref`);
      return 2;
    }
    const file = credentialsPath(args.demoProjectRef ?? "local", args.credentialsFile, ROOT);
    writeCredentials(file, demoLogins(passwordsFor(file, process.env.DEMO_PASSWORD_SECRET)));
    log(`logins written to ${file} (mode 600)`);
    return 0;
  }
  const decision = demoTargetDecision(args, process.env);
  if (!decision.target) {
    console.error(`${TAG} REFUSED: not a demo target.`);
    for (const p of decision.problems) console.error(`  - ${p}`);
    return 1;
  }

  let target: Target;
  if (decision.target === "local") {
    loadTestEnv(ROOT);
    loadLocalStackKeys(ROOT);
    assertLocalTestEnv();
    target = { url: process.env.NEXT_PUBLIC_SUPABASE_URL!, publishableKey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, secretKey: process.env.SUPABASE_SECRET_KEY! };
  } else {
    target = { url: process.env.DEMO_SUPABASE_URL!, publishableKey: process.env.DEMO_PUBLISHABLE_KEY!, secretKey: process.env.DEMO_SECRET_KEY! };
  }
  const label = decision.target === "local" ? "local" : `demo ${args.demoProjectRef}`;
  // The credentials file first: a bad path or a non-private directory stops the run before anything is wiped.
  const file = credentialsPath(decision.target === "local" ? "local" : args.demoProjectRef!, args.credentialsFile, ROOT);
  const passwords = passwordsFor(file, process.env.DEMO_PASSWORD_SECRET);
  if (!args.wipeOnly) writeCredentials(file, demoLogins(passwords));

  const admin = adminClient(target);
  const existing = await findDemoTenants(admin);
  if (decision.target === "demo") {
    const foreign = await foreignTenantCount(admin);
    if (foreign > 0) {
      console.error(`${TAG} REFUSED: the target holds ${foreign} clinic(s) that are not demo clinics; this is not a demo database.`);
      return 1;
    }
    // A database with no demo clinic is seeded only on purpose (never by the scheduled reset): an empty project could be
    // a new production database.
    if (existing.tenantIds.length === 0 && !args.firstRun) {
      console.error(`${TAG} REFUSED: ${label} holds no demo clinic; the very first seed of a demo database needs --first-run.`);
      return 1;
    }
    if (existing.tenantIds.length > 0 && args.firstRun) {
      console.error(`${TAG} REFUSED: --first-run on a database that already holds demo clinics.`);
      return 1;
    }
  }

  if (args.wipeOnly || args.reset) {
    await wipeDemo(admin, log);
    if (args.wipeOnly) return 0;
  } else if (existing.tenantIds.length || existing.demoUserIds.length) {
    console.error(`${TAG} demo clinics already exist on ${label}; run with --reset to rebuild them.`);
    return 1;
  }

  const now = new Date();
  const seed = args.seed ?? DEFAULT_SEED;
  const plans = generateDemoPlans(CLINICS, seed, now);
  const started = Date.now();
  const results = await seedDemo(target, plans, passwords, now, log);
  for (const [i, r] of results.entries()) {
    const c = planCounts(plans[i]);
    log(`${r.clinic}: ${JSON.stringify(r.counts)} | today ${JSON.stringify(c.live)} | next days ${c.upcoming} booking(s)`);
  }
  log(`done on ${label} in ${Math.round((Date.now() - started) / 1000)} s (seed "${seed}", clinic date ${plans[0].today}).`);
  log(`logins: ${demoLogins(passwords).length}, written to ${file} (mode 600)`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`${TAG} ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
