/**
 * Readiness check `environment-row` (V2-15 15-01, migration 000205): platform_settings.environment exists. Locally it is
 * reported (a local stack is `local`); on production the pasted verify output must say `production` (set once, by the PO,
 * in docs/runbooks/production-bootstrap.sql through platform.set_environment; one-way).
 */
import { fail, info, localPsql, pass } from "./lib.mjs";

const check = {
  id: "environment-row",
  title: "platform_settings.environment present (production on the production database)",
  proves: ["supabase-prod (000205 guards present; the production mark is checked on --pasted)"],
  async local(ctx) {
    const rows = localPsql(
      "select coalesce((select environment from public.platform_settings where id), '<no row>'), " +
        "(select count(*) from pg_trigger where tgname in ('plan_prices_production_guard', 'platform_settings_environment_guard') and tgenabled = 'O')::text",
      ctx.root,
    );
    const [[environment, triggers]] = rows;
    if (triggers !== "2") return fail(`the 000205 guard triggers are not both enabled (${triggers} of 2)`);
    if (!["local", "staging", "production"].includes(environment)) return fail(`environment is ${environment}`);
    return environment === "production"
      ? info("this local stack is marked production (expected only in the readiness spec)")
      : pass(`environment column present (this stack: ${environment}); both guard triggers enabled`);
  },
  pasted(ctx) {
    const v = ctx.verify;
    if (!v) return fail("verify.txt not pasted");
    if (v.environment !== "production") return fail(`environment is ${v.environment ?? "missing"}, not production (run production-bootstrap.sql)`);
    if (v.guard_triggers !== "2") return fail(`guard_triggers ${v.guard_triggers ?? "missing"} (expected 2)`);
    return pass("production database marked production; both guard triggers enabled");
  },
};

export default check;
