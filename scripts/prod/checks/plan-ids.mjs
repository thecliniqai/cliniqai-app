/**
 * Readiness check `plan-ids` (V2-15 15-01, migration 000205; roadmap §17.1 "Razorpay in live mode ... no AI plan IDs"): no
 * plan_prices row carries a test-looking provider plan id (private.provider_plan_id_looks_test), and no AI plan has a
 * provider plan id (no AI is sold, PO-21). On production the Standard plan also needs one live-shaped id active now.
 *
 * HONEST LIMIT: Razorpay test- and live-mode plan ids share the `plan_` shape, so "live-shaped" is not "live". The checker
 * compensates with the key mode (/api/ready, check `razorpay-key-mode`: a live key cannot use a test-mode plan) and the
 * bootstrap runbook's verify step (the PO fetches the plan with the live key).
 */
import { fail, localPsql, pass } from "./lib.mjs";

export const PLAN_IDS_SQL =
  "select (select count(*) from public.plan_prices where private.provider_plan_id_looks_test(provider_plan_id))::text, " +
  "(select count(*) from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.category = 'ai' and pp.provider_plan_id is not null)::text";

const check = {
  id: "plan-ids",
  title: "No test-looking provider plan id; no AI plan id",
  proves: ["razorpay-live (no test plan ids, no AI plan IDs)"],
  async local(ctx) {
    const [[testLike, aiIds]] = localPsql(PLAN_IDS_SQL, ctx.root);
    const problems = [];
    if (testLike !== "0") problems.push(`${testLike} plan_prices row(s) carry a test-looking provider plan id`);
    if (aiIds !== "0") problems.push(`${aiIds} AI plan price(s) carry a provider plan id (no AI is sold)`);
    return problems.length ? fail(problems.join("; ")) : pass("0 test-looking provider plan ids; 0 AI plan ids");
  },
  pasted(ctx) {
    const v = ctx.verify;
    if (!v) return fail("verify.txt not pasted");
    const problems = [];
    if (v.test_like_plan_ids !== "0") problems.push(`test_like_plan_ids ${v.test_like_plan_ids ?? "missing"} (expected 0)`);
    if (v.ai_plan_ids !== "0") problems.push(`ai_plan_ids ${v.ai_plan_ids ?? "missing"} (expected 0)`);
    if (!(Number(v.standard_live_plan_ids) >= 1)) problems.push("no live-shaped Standard plan id active now (bootstrap step 3, or the comp fallback in writing)");
    return problems.length ? fail(problems.join("; ")) : pass("Standard has a live-shaped plan id; 0 test-looking ids; 0 AI plan ids");
  },
};

export default check;
