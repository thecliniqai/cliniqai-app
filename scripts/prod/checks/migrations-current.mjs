/**
 * Readiness check `migrations-current` (V2-15 15-01): the newest applied migration equals the version this build expects
 * (app/api/ready/expected-migration.ts, the value /api/ready compares). On production the pasted verify output (and
 * /api/ready `checks.schema: "current"`) must show the same.
 */
import { fail, localPsql, pass } from "./lib.mjs";

const check = {
  id: "migrations-current",
  title: "Applied schema equals this build's EXPECTED_MIGRATION",
  proves: ["migrations (approval-gated; reproducible from scratch)"],
  async local(ctx) {
    const [[latest]] = localPsql("select coalesce(max(version), '<none>') from supabase_migrations.schema_migrations", ctx.root);
    return latest === ctx.expectedMigration
      ? pass(`latest applied ${latest} = EXPECTED_MIGRATION`)
      : fail(`latest applied ${latest}, this build expects ${ctx.expectedMigration} (npx supabase db reset --local)`);
  },
  pasted(ctx) {
    const v = ctx.verify;
    const problems = [];
    if (!v) return fail("verify.txt not pasted");
    if (v.latest_migration !== ctx.expectedMigration) problems.push(`latest_migration ${v.latest_migration ?? "missing"}, expected ${ctx.expectedMigration}`);
    if (ctx.ready && ctx.ready.checks?.schema !== "current") problems.push(`/api/ready schema is ${ctx.ready.checks?.schema ?? "missing"}`);
    return problems.length ? fail(problems.join("; ")) : pass(`production at ${ctx.expectedMigration}`);
  },
};

export default check;
