/**
 * Readiness check `migrate-workflow` (V2-15 15-01, D-2): .github/workflows/production-migrate.yml exists and passes the
 * workflow policy (scripts/ci/workflow-policy.mjs: workflow_dispatch only, every job in the reviewed `production`
 * Environment, secrets in step env only, pinned actions, read-only token). The PO dispatches it; agents never do.
 */
import fs from "node:fs";
import path from "node:path";
import { checkWorkflow } from "../../ci/workflow-policy.mjs";
import { fail, pass } from "./lib.mjs";

function evaluate(ctx) {
  const rel = ".github/workflows/production-migrate.yml";
  const file = path.join(ctx.root, rel);
  if (!fs.existsSync(file)) return fail(`${rel} is missing`);
  const failures = checkWorkflow(rel, fs.readFileSync(file, "utf8"));
  return failures.length
    ? fail(failures.map((f) => `${f.rule} line ${f.line}`).join("; "))
    : pass("production-migrate.yml present; workflow policy green (dispatch only, production Environment gate)");
}

const check = {
  id: "migrate-workflow",
  title: "Approval-gated production migrate workflow present and policy-clean",
  proves: ["migrations (approval-gated)"],
  local: async (ctx) => evaluate(ctx),
  pasted: (ctx) => evaluate(ctx),
};

export default check;
