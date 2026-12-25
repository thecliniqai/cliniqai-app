/**
 * Workflow policy (V2-03 03-08; rulings R-9, R-19, R-21; threat T-03-09): scripts/ci/workflow-policy.mjs fails, naming
 * the rule, on an unpinned `uses:`, a PR trigger on a staging workflow, a staging secret in a job without an
 * `environment`, a missing top-level `permissions`, `pull_request_target` and a secrets dump; the repository's own
 * workflows pass, and the same regressions introduced into those real files are caught.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkWorkflow, dynamicSecretLines } from "@/scripts/ci/workflow-policy.mjs";
import { ROOT, runNodeChecker } from "./run-checker";

const fixture = (name: string) => `lint-fixtures/workflows/${name}`;
const workflow = (name: string) => fs.readFileSync(path.join(ROOT, ".github/workflows", name), "utf8");
/** The only branch condition a staging job may start its `if:` with (PO 2026-12-25; feature/v2 until it is deleted). */
const STAGING_REFS = "(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/feature/v2')";
const rules = (file: string, text: string) => checkWorkflow(file, text).map((f) => f.rule);

describe("workflow policy checker (CLI, the way the static job runs it)", () => {
  it("passes the repository's workflows, including staging.yml and drift.yml", () => {
    const r = runNodeChecker("workflow-policy.mjs", []);
    expect(r.stderr).toBe("");
    expect(r.stdout).toMatch(/workflow-policy: PASS \(\d+ workflow\(s\)\)/);
    expect(r.status).toBe(0);
    for (const name of ["staging.yml", "drift.yml"]) expect(fs.existsSync(path.join(ROOT, ".github/workflows", name))).toBe(true);
  });

  it("passes a clean fixture whose comments mention a tag pin and pull_request_target", () => {
    const r = runNodeChecker("workflow-policy.mjs", [fixture("clean.yml")]);
    expect(r.status).toBe(0);
  });

  it.each([
    ["unpinned-uses.yml", "uses-pinned", ":10 ", "actions/checkout@v4"],
    ["staging-pull-request.yml", "staging-no-pr-trigger", ":4 ", "`pull_request`"],
    ["staging-secret-without-environment.yml", "staging-secret-needs-environment", ":14 ", "job `migrate` uses secrets.STAGING_DB_URL"],
    ["no-permissions.yml", "top-level-permissions", ":1 ", "permissions"],
    ["pull-request-target.yml", "no-pull-request-target", ":3 ", "pull_request_target"],
    ["secrets-dump.yml", "no-secrets-dump", ":12 ", "toJSON(secrets)"],
  ])("%s exits 1 naming rule %s", (file, rule, line, detail) => {
    const r = runNodeChecker("workflow-policy.mjs", [fixture(file)]);
    expect(r.status).toBe(1);
    const failures = r.stderr.split("\n").filter((l) => l.startsWith("workflow-policy: FAIL"));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`${fixture(file)}${line}[${rule}]`);
    expect(failures[0]).toContain(detail);
  });

  it("exits 2 on an unreadable file", () => {
    expect(runNodeChecker("workflow-policy.mjs", ["lint-fixtures/workflows/does-not-exist.yml"]).status).toBe(2);
  });
});

describe("workflow policy on regressions of the real staging workflows", () => {
  it("staging.yml gains a pull_request trigger -> staging-no-pr-trigger (by file name)", () => {
    const text = workflow("staging.yml").replace(/^on:\n/m, "on:\n  pull_request:\n");
    expect(rules(".github/workflows/staging.yml", text)).toEqual(["staging-no-pr-trigger"]);
  });

  it("drift.yml gains a workflow_run trigger -> staging-no-pr-trigger (and, 04-07c, workflow-run-pinned on each job)", () => {
    const text = workflow("drift.yml").replace(/^on:\n/m, 'on:\n  workflow_run:\n    workflows: ["CI"]\n');
    expect([...new Set(rules(".github/workflows/drift.yml", text))].sort()).toEqual(["staging-no-pr-trigger", "workflow-run-pinned"]);
  });

  it("the migrate job loses its environment -> staging-secret-needs-environment for each STAGING_DB_URL reference", () => {
    const original = workflow("staging.yml");
    const text = original.replace(/(\n  migrate:[\s\S]*?)\n    environment: staging\n/, "$1\n");
    expect(text).not.toBe(original);
    const found = checkWorkflow(".github/workflows/staging.yml", text);
    // Without an Environment there is no accepted form of its two migration steps either.
    const secrets = found.filter((f) => f.rule !== "migration-command");
    expect(found.length - secrets.length).toBe(2);
    expect(secrets.length).toBeGreaterThanOrEqual(3);
    for (const f of secrets) {
      expect(f.rule).toBe("staging-secret-needs-environment");
      expect(f.message).toContain("job `migrate` uses secrets.STAGING_DB_URL");
    }
  });

  it("a staging secret moved to the workflow-level env -> staging-secret-needs-environment", () => {
    const text = workflow("drift.yml").replace(/^permissions:\n/m, "env:\n  RO: ${{ secrets.STAGING_DB_URL_RO }}\npermissions:\n");
    const found = checkWorkflow(".github/workflows/drift.yml", text);
    expect(found).toHaveLength(1);
    expect(found[0].rule).toBe("staging-secret-needs-environment");
    expect(found[0].message).toContain("outside a job");
  });

  it("ci.yml with a tag-pinned checkout and without top-level permissions -> two rules", () => {
    const text = workflow("ci.yml")
      .replace(/actions\/checkout@[0-9a-f]{40}/, "actions/checkout@v7")
      .replace(/^permissions:\n  contents: read\n/m, "");
    expect(rules(".github/workflows/ci.yml", text).sort()).toEqual(["top-level-permissions", "uses-pinned"]);
  });
});

/** A full commit SHA, so the pin rule stays quiet and each case isolates its own rule. */
const PIN = "3d3c42e5aac5ba805825da76410c181273ba90b1";

describe("workflow policy enforces every rule the staging/drift headers claim (03-13b M-POLICY)", () => {
  // The review's bypass fixture (A M-3), verbatim in shape: flow-style triggers with pull_request, write-all, job-level
  // write scopes, a staging secret in job-level env, setup-node's npm cache and an untrusted context in run:.
  const BYPASS_FLOW = [
    "name: bypass",
    "on: { pull_request: { branches: [feature/v2] }, workflow_dispatch: {} }",
    "permissions: write-all",
    "jobs:",
    "  migrate:",
    "    runs-on: ubuntu-24.04",
    "    environment: staging",
    "    permissions:",
    "      contents: write",
    "      id-token: write",
    "    env:",
    "      DB: ${{ secrets.STAGING_DB_URL }}",
    "    steps:",
    `      - uses: actions/setup-node@${PIN}`,
    "        with:",
    "          cache: npm",
    '      - run: echo "${{ github.head_ref }}"',
    "",
  ].join("\n");
  // The same workflow in block style, so every individual rule fires.
  const BYPASS_BLOCK = BYPASS_FLOW.replace(
    "on: { pull_request: { branches: [feature/v2] }, workflow_dispatch: {} }",
    "on:\n  pull_request:\n    branches: [feature/v2]\n  workflow_dispatch:",
  );

  it("the flow-style bypass fixture fails (CLI exit 1) instead of passing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-policy-"));
    try {
      const file = path.join(dir, "staging.yml");
      fs.writeFileSync(file, BYPASS_FLOW);
      const r = runNodeChecker("workflow-policy.mjs", [file]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("[parseable-yaml] flow mappings ({ … }) are not supported");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the block-style bypass names every rule it breaks", () => {
    const found = rules(".github/workflows/staging.yml", BYPASS_BLOCK);
    expect([...new Set(found)].sort()).toEqual(
      [
        "no-write-all",
        "privileged-no-cache",
        "run-no-untrusted-expression",
        "staging-no-pr-trigger",
        // 04-00 (L-5): its `migrate` job has no read-only `plan` job to wait for.
        "staging-plan-before-migrate",
        "staging-read-only-token",
        "staging-secret-step-scope",
        // 04-06: its staging job has no job-level `if:` limiting it to main or feature/v2.
        "staging-branch-only",
        // PR #111 review: nor a concurrency group.
        "environment-concurrency",
        // 2026-12-25: nor the condition that keeps the inactive branch out of the reviewed Environment.
        "staging-active-branch",
        // 04-07c (L-3): nor the case-sensitive ref check as its first step.
        "staging-exact-ref-step",
      ].sort(),
    );
    expect(found.filter((r) => r === "staging-read-only-token")).toHaveLength(2); // contents and id-token
  });

  const staging = () => workflow("staging.yml");
  const drift = () => workflow("drift.yml");
  /** Applies `edit`, checks it changed the text, returns the rules found. */
  const after = (name: string, original: string, edit: (t: string) => string) => {
    const text = edit(original);
    expect(text, "the edit did not apply").not.toBe(original);
    return rules(`.github/workflows/${name}`, text);
  };

  it.each<[string, string, (t: string) => string, string[]]>([
    ["triggers as a flow list with pull_request", "staging.yml", (t) => t.replace(/^on:\n/m, "on: [push, pull_request]\nx-old-on:\n"), ["staging-no-pr-trigger"]],
    ["an issue_comment trigger", "drift.yml", (t) => t.replace(/^on:\n/m, "on:\n  issue_comment:\n"), ["staging-no-pr-trigger"]],
    ["a pull_request_review trigger", "staging.yml", (t) => t.replace(/^on:\n/m, "on:\n  pull_request_review:\n"), ["staging-no-pr-trigger"]],
    ["permissions: write-all", "drift.yml", (t) => t.replace(/^permissions:\n  contents: read\n/m, "permissions: write-all\n"), ["no-write-all"]],
    ["a job-level contents: write", "staging.yml", (t) => t.replace("    environment: staging\n", "    environment: staging\n    permissions:\n      contents: write\n"), ["staging-read-only-token"]],
    [
      "a staging secret in job-level env",
      "drift.yml",
      (t) => t.replace("    environment: staging-readonly\n", "    environment: staging-readonly\n    env:\n      RO: ${{ secrets.STAGING_DB_URL_RO }}\n"),
      ["staging-secret-step-scope"],
    ],
    [
      "a staging secret in a step's with:",
      "staging.yml",
      (t) => t.replace("          node-version-file: .nvmrc\n", "          node-version-file: .nvmrc\n          token: ${{ secrets.STAGING_SECRET_KEY }}\n"),
      // The first setup-node is the `plan` job's (Environment staging-readonly, 04-00), so 04-06's rule fires too.
      ["staging-secret-step-scope", "staging-readonly-secrets-ro"],
    ],
    ["setup-node's npm cache", "staging.yml", (t) => t.replace("          node-version-file: .nvmrc\n", "          node-version-file: .nvmrc\n          cache: npm\n"), ["privileged-no-cache"]],
    [
      "an actions/cache step",
      "drift.yml",
      (t) => t.replace("      - name: npm ci (no install scripts)\n", `      - uses: actions/cache@${PIN}\n        with:\n          path: x\n          key: k\n      - name: npm ci (no install scripts)\n`),
      ["privileged-no-cache"],
    ],
    ["npm ci without --ignore-scripts", "staging.yml", (t) => t.replace("run: npm ci --ignore-scripts\n", "run: npm ci\n"), ["privileged-ignore-scripts"]],
    ["a checkout that persists credentials", "drift.yml", (t) => t.replace("          persist-credentials: false\n", "          persist-credentials: true\n"), ["privileged-checkout-no-persist"]],
    ["any expression in a staging run:", "staging.yml", (t) => t.replace('run: node scripts/staging/wait-for-release.mjs "$STAGING_ORIGIN" "$RELEASE_SHA"', "run: node scripts/staging/wait-for-release.mjs ${{ vars.STAGING_ORIGIN }}"), ["run-no-untrusted-expression"]],
    [
      "a staging secret hidden in a shell comment of a run: script",
      "staging.yml",
      (t) => t.replace('          if [ "$TASK" = "seed-reset" ]; then\n', '          # ${{ secrets.STAGING_SECRET_KEY }}\n          if [ "$TASK" = "seed-reset" ]; then\n'),
      ["run-no-untrusted-expression", "staging-secret-step-scope"],
    ],
    ["a YAML anchor", "drift.yml", (t) => t.replace("    runs-on: ubuntu-24.04\n", "    runs-on: &os ubuntu-24.04\n"), ["parseable-yaml"]],
    ["a duplicate key", "drift.yml", (t) => t.replace("    runs-on: ubuntu-24.04\n", "    runs-on: ubuntu-24.04\n    runs-on: ubuntu-22.04\n"), ["parseable-yaml"]],
  ])("staging/drift regression: %s", (_label, name, edit, expected) => {
    const found = after(name, name === "staging.yml" ? staging() : drift(), edit);
    expect([...new Set(found)].sort()).toEqual([...expected].sort());
  });

  it("ci.yml: an untrusted context in run: fails even outside staging; the existing safe expressions pass", () => {
    const ci = workflow("ci.yml");
    expect(rules(".github/workflows/ci.yml", ci)).toEqual([]);
    for (const expr of ["github.head_ref", "github.event.pull_request.title", "inputs.lane", "steps.pw.outputs.version", "secrets.GITHUB_TOKEN"]) {
      const found = after("ci.yml", ci, (t) => t.replace("run: node scripts/ci/assert-no-env-files.mjs", `run: echo "\${{ ${expr} }}"`));
      expect(found, expr).toEqual(["run-no-untrusted-expression"]);
    }
  });

  it("ci.yml keeps its npm caches and plain npm ci (no environment, not a staging workflow)", () => {
    expect(rules(".github/workflows/ci.yml", workflow("ci.yml"))).toEqual([]);
    expect(rules(".github/workflows/nightly.yml", workflow("nightly.yml"))).toEqual([]);
  });
});

/**
 * V2-04 04-00 (review A L-5, L-7; R-47): in staging.yml the `migrate` job needs the read-only `plan` job (Environment
 * `staging-readonly`), and no staging `run:` prints a database URL with its password for a CLI. Each regression is made
 * on the real staging.yml, so the committed file is what the rules are proved against.
 */
describe("workflow policy: plan before migrate and password-free CLI URLs (04-00)", () => {
  const staging = () => workflow("staging.yml");
  const after = (edit: (t: string) => string, name = "staging.yml", original = staging()) => {
    const text = edit(original);
    expect(text, "the edit did not apply").not.toBe(original);
    return checkWorkflow(`.github/workflows/${name}`, text);
  };

  it("the committed staging.yml has a plan job in staging-readonly that migrate needs, and passes", () => {
    const text = staging();
    expect(text).toMatch(/\n  plan:\n[\s\S]*?\n    environment: staging-readonly\n/);
    expect(text).toMatch(/\n  migrate:\n    name: migrate\n    needs: plan\n/);
    expect(checkWorkflow(".github/workflows/staging.yml", text)).toEqual([]);
  });

  it("Environment staging-backup is accepted in backup.yml only (04-05a, R-48)", () => {
    const backup = workflow("backup.yml");
    expect(backup).toMatch(/\n    environment: staging-backup\n/);
    expect(checkWorkflow(".github/workflows/backup.yml", backup)).toEqual([]);
    // The same job in any other workflow file is refused, by name or in the mapping form.
    for (const name of ["staging.yml", "drift.yml", "backup-copy.yml", "nightly.yml"]) {
      const found = checkWorkflow(`.github/workflows/${name}`, backup).filter((f) => f.rule === "staging-backup-environment-scope");
      expect(found, name).toHaveLength(1);
      expect(found[0].message).toContain("only backup.yml may");
    }
    const mapping = backup.replace("    environment: staging-backup\n", "    environment:\n      name: staging-backup\n");
    expect(checkWorkflow(".github/workflows/other.yml", mapping).map((f) => f.rule)).toContain("staging-backup-environment-scope");
    // It still counts as a staging workflow: a PR trigger is refused.
    const pr = backup.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request:\n");
    expect(checkWorkflow(".github/workflows/backup.yml", pr).map((f) => f.rule)).toContain("staging-no-pr-trigger");
  });

  it("migrate without `needs: plan` fails (L-5)", () => {
    const found = after((t) => t.replace("    needs: plan\n", ""));
    expect(found.map((f) => f.rule)).toEqual(["staging-plan-before-migrate"]);
    expect(found[0].message).toContain("must declare `needs: plan`");
  });

  it("a plan job that runs in the reviewed staging Environment fails (L-5)", () => {
    const found = after((t) => t.replace(/(\n  plan:[\s\S]*?\n    environment: )staging-readonly\n/, "$1staging\n"));
    expect(found.map((f) => f.rule)).toEqual(["staging-plan-before-migrate"]);
    expect(found[0].message).toContain("must run in Environment `staging-readonly`");
  });

  it("no plan job at all fails, even if migrate still names it (L-5)", () => {
    const found = after((t) => t.replace(/\n  plan:\n[\s\S]*?\n(?=  migrate:\n)/, "\n"));
    expect(found.map((f) => f.rule)).toEqual(["staging-plan-before-migrate"]);
    expect(found[0].message).toContain("no `plan` job");
  });

  it.each([
    ["a flow list", (t: string) => t.replace("    needs: plan\n", "    needs: [plan]\n")],
    ["a block list", (t: string) => t.replace("    needs: plan\n", "    needs:\n      - plan\n")],
  ])("`needs` written as %s passes", (_label, edit) => {
    expect(after(edit)).toEqual([]);
  });

  it("a staging run: that prints the database URL with its password fails (L-7)", () => {
    const found = after((t) => t.replace("--print-db-url --no-password)", "--print-db-url)"));
    expect(found.map((f) => f.rule).sort()).toEqual(["migration-command", "staging-db-url-no-password"]);
    expect(found.find((f) => f.rule === "staging-db-url-no-password")?.message).toContain("without `--no-password`");
  });

  it("the same command in drift.yml (a staging workflow) fails too; outside staging workflows the rule does not apply", () => {
    const drift = workflow("drift.yml");
    const edit = (t: string) =>
      t.replace("run: node scripts/staging/schema-drift.mjs --out drift-report", 'run: |\n          DB_URL="$(node scripts/staging/target-guard.mjs --var STAGING_DB_URL_RO --print-db-url)"\n          node scripts/staging/schema-drift.mjs --out drift-report');
    expect(after(edit, "drift.yml", drift).map((f) => f.rule)).toEqual(["staging-db-url-no-password"]);
    const ci = workflow("ci.yml");
    expect(after((t) => t.replace("run: node scripts/ci/assert-no-env-files.mjs", "run: node scripts/staging/target-guard.mjs --var X --print-db-url"), "ci.yml", ci)).toEqual([]);
  });
});

/**
 * V2-04 04-06 (R-28; T-04-15, T-04-17): the staging ops report workflow. It is a staging workflow (Environment
 * `staging-readonly`), so every staging rule applies; three rules are new: a `staging-readonly` job reads only `*_RO`
 * secrets, every job in a `staging*` Environment is limited to main or feature/v2 by its `if:`, and every job of
 * `ops-report.yml` runs in `staging-readonly`. Each regression is made on the committed file.
 */
describe("workflow policy: the read-only ops report (04-06)", () => {
  const report = () => workflow("ops-report.yml");
  const after = (edit: (t: string) => string, name = "ops-report.yml", original = report()) => {
    const text = edit(original);
    expect(text, "the edit did not apply").not.toBe(original);
    return checkWorkflow(`.github/workflows/${name}`, text);
  };

  it("the committed ops-report.yml passes: staging-readonly, main or feature/v2 only, read-only token, pinned actions, no PR trigger", () => {
    const text = report();
    expect(text).toMatch(/\n    environment: staging-readonly\n/);
    expect(text).toContain(`\n    if: \${{ ${STAGING_REFS} }}\n`);
    expect(text).toMatch(/\npermissions:\n  contents: read\n\n/);
    expect(text).toContain("run: node scripts/ops/ops-report.mjs --out ops-report/ops-report.json --hours 48");
    expect(text).not.toMatch(/pull_request|workflow_run/);
    expect(checkWorkflow(".github/workflows/ops-report.yml", text)).toEqual([]);
  });

  it("the job moved to the reviewed staging Environment (write credentials) -> ops-report-read-only", () => {
    const found = after((t) => t.replace("    environment: staging-readonly\n", "    environment: staging\n"));
    // The reviewed Environment also needs the default-branch condition and the staging queue the report does not have.
    expect(found.map((f) => f.rule).sort()).toEqual(["environment-concurrency", "ops-report-read-only", "staging-active-branch"]);
    expect(found.find((f) => f.rule === "ops-report-read-only")?.message).toContain("must run in Environment `staging-readonly`");
  });

  it("the write database URL in the staging-readonly job -> staging-readonly-secrets-ro (any workflow)", () => {
    const found = after((t) => t.replace(/STAGING_DB_URL_RO: \$\{\{ secrets\.STAGING_DB_URL_RO \}\}\n(\s+SUPABASE_PROJECT_REF_STAGING: \$\{\{ vars\.SUPABASE_PROJECT_REF_STAGING \}\}\n\s+run: node scripts\/ops)/, "STAGING_DB_URL_RO: ${{ secrets.STAGING_DB_URL }}\n$1"));
    expect(found.map((f) => f.rule)).toEqual(["staging-readonly-secrets-ro"]);
    expect(found[0].message).toContain("uses secrets.STAGING_DB_URL;");
    // The same rule in drift.yml (a non-STAGING secret name too), and the plan job of staging.yml.
    const drift = workflow("drift.yml");
    expect(after((t) => t.replace("secrets.SUPABASE_ACCESS_TOKEN_STAGING_RO", "secrets.SUPABASE_ACCESS_TOKEN"), "drift.yml", drift).map((f) => f.rule)).toEqual([
      "staging-readonly-secrets-ro",
    ]);
    const staging = workflow("staging.yml");
    const plan = after((t) => t.replace(/(\n  plan:[\s\S]*?)STAGING_DB_URL_RO: \$\{\{ secrets\.STAGING_DB_URL_RO \}\}/, "$1STAGING_DB_URL_RO: ${{ secrets.STAGING_DB_URL }}"), "staging.yml", staging);
    expect(plan.map((f) => f.rule)).toEqual(["staging-readonly-secrets-ro"]);
  });

  it.each([
    ["no job-level if", (t: string) => t.replace(`    if: \${{ ${STAGING_REFS} }}\n`, ""), "has no job-level `if:`"],
    ["a third branch", (t: string) => t.replace(STAGING_REFS, STAGING_REFS.replace(")", " || github.ref == 'refs/heads/v2/x')")), "does not start with"],
    ["another branch in place of main", (t: string) => t.replace("(github.ref == 'refs/heads/main' ||", "(github.ref == 'refs/heads/v2/x' ||"), "does not start with"],
    ["the two branches without parentheses", (t: string) => t.replace(STAGING_REFS, STAGING_REFS.slice(1, -1)), "does not start with"],
    ["a branch prefix", (t: string) => t.replace(STAGING_REFS, "startsWith(github.ref, 'refs/heads/')"), "does not start with"],
    ["the default branch instead of the two names", (t: string) => t.replace(STAGING_REFS, "github.ref_name == github.event.repository.default_branch"), "does not start with"],
    ["a second expression around the guard", (t: string) => t.replace(`${STAGING_REFS} }}`, `${STAGING_REFS} && false }} \${{ true }}`), "does not start with"],
    ["an || that bypasses the branch", (t: string) => t.replace(`${STAGING_REFS} }}`, `${STAGING_REFS} && github.actor == 'x' || github.event_name == 'workflow_dispatch' }}`), "top-level `||`"],
    ["the branch check second", (t: string) => t.replace(STAGING_REFS, `github.event_name == 'schedule' && ${STAGING_REFS}`), "does not start with"],
  ])("%s -> staging-branch-only", (_label, edit, detail) => {
    const found = after(edit);
    expect(found.map((f) => f.rule)).toEqual(["staging-branch-only"]);
    expect(found[0].message).toContain(detail);
  });

  it("an || inside parentheses after the branch check passes (staging.yml's form); the rule covers backup.yml and drift.yml jobs", () => {
    expect(after((t) => t.replace(`${STAGING_REFS} }}`, `${STAGING_REFS} && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}`))).toEqual([]);
    for (const name of ["backup.yml", "drift.yml", "staging.yml"]) {
      const original = workflow(name);
      const found = after((t) => t.replace("|| github.ref == 'refs/heads/feature/v2')", "|| github.ref != 'refs/heads/feature/v2')"), name, original);
      expect(found.map((f) => f.rule), name).toEqual(["staging-branch-only"]);
    }
  });

  it("the standing staging rules bite on ops-report.yml too (it is a staging workflow)", () => {
    expect(after((t) => t.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  pull_request:\n")).map((f) => f.rule)).toEqual(["staging-no-pr-trigger"]);
    expect(after((t) => t.replace("  contents: read\n", "  contents: write\n")).map((f) => f.rule)).toEqual(["staging-read-only-token"]);
    expect(after((t) => t.replace("run: node scripts/ops/ops-report.mjs --out", 'run: echo "${{ secrets.STAGING_DB_URL_RO }}"; node scripts/ops/ops-report.mjs --out')).map((f) => f.rule)).toContain("run-no-untrusted-expression");
    expect(after((t) => t.replace("run: npm ci --ignore-scripts\n", "run: npm ci\n")).map((f) => f.rule)).toEqual(["privileged-ignore-scripts"]);
    expect(after((t) => t.replace("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7")).map((f) => f.rule)).toEqual(["uses-pinned"]);
    expect(after((t) => t.replace("          node-version-file: .nvmrc\n", "          node-version-file: .nvmrc\n          cache: npm\n")).map((f) => f.rule)).toEqual(["privileged-no-cache"]);
  });
});

/**
 * V2-04 04-07c (review C M-1, L-2, L-3; triage M-POLICY): the reviewer's bypasses. Each fixture in
 * lint-fixtures/workflows/bypass-*.yml passed the policy as committed at 0dc606b (exit 0; before/after in
 * evidence/04-07c/workflow-policy-bypass-before-after.txt) and is now refused, naming each rule it breaks. The same
 * bypasses are then applied to the committed workflows, and the backup alert's conditions are evaluated against a fork
 * PR's spoofed run with GitHub's case-insensitive string comparison.
 */
describe("workflow policy: environment, secret-name and workflow_run bypasses (04-07c)", () => {
  const ruleSet = (file: string, text: string) => [...new Set(rules(file, text))].sort();

  it.each([
    [
      "bypass-environment-expression.yml",
      ["environment-literal", "no-dynamic-secret", "staging-branch-only", "staging-exact-ref-step", "staging-no-pr-trigger", "workflow-run-pinned"],
    ],
    ["bypass-environment-matrix.yml", ["environment-literal", "no-dynamic-secret", "staging-exact-ref-step"]],
    ["bypass-environment-case.yml", ["environment-known", "staging-backup-environment-scope"]],
    ["bypass-readonly-case.yml", ["environment-known", "staging-readonly-secrets-ro"]],
    ["bypass-workflow-run-name-only.yml", ["workflow-run-pinned"]],
  ])("%s is refused (CLI exit 1) naming %j", (file, expected) => {
    const r = runNodeChecker("workflow-policy.mjs", [fixture(file)]);
    expect(r.status).toBe(1);
    const found = [...new Set([...r.stderr.matchAll(/\[([a-z0-9-]+)\]/g)].map((m) => m[1]))].sort();
    expect(found).toEqual(expected);
  });

  it("the bypasses applied to the committed backup.yml: expression, matrix, mixed-case and unknown Environment names", () => {
    const backup = workflow("backup.yml");
    const env = (name: string) => backup.replace("    environment: staging-backup\n", `    environment: ${name}\n`);
    expect(ruleSet(".github/workflows/backup.yml", env("${{ vars.BK_ENV }}"))).toEqual(["environment-literal"]);
    expect(ruleSet(".github/workflows/backup.yml", env("${{ matrix.e }}"))).toEqual(["environment-literal"]);
    expect(ruleSet(".github/workflows/backup.yml", env("Staging-Backup"))).toEqual(["environment-known"]);
    expect(ruleSet(".github/workflows/backup.yml", env("prod"))).toEqual(["environment-known"]);
    // C4: `production` exists now, but backup.yml (staging secrets, a schedule) cannot use it.
    expect(ruleSet(".github/workflows/backup.yml", env("production"))).toEqual(["environment-concurrency", "environment-family", "main-dispatch-only", "main-exact-ref-step", "main-only", "release-confirm", "release-green-run"]);
    const mapping = backup.replace("    environment: staging-backup\n", "    environment:\n      name: ${{ inputs.env }}\n");
    expect(ruleSet(".github/workflows/backup.yml", mapping)).toEqual(["environment-literal"]);
    // A mixed-case `staging-backup` in another file is caught by the scope rule too (names compared lower-cased).
    expect(ruleSet(".github/workflows/other.yml", env("STAGING-BACKUP"))).toEqual(["environment-known", "staging-backup-environment-scope"]);
  });

  it("a computed index into secrets is refused wherever it appears; literal reads and other contexts pass", () => {
    const backup = workflow("backup.yml");
    for (const expr of ["secrets[matrix.n]", "secrets[ format('{0}_{1}', 'BACKUP', 'S3_BUCKET') ]", "secrets[inputs.name]", "fromJSON(toJSON(secrets))[matrix.n]"]) {
      const text = backup.replace("BACKUP_S3_BUCKET: ${{ secrets.BACKUP_S3_BUCKET }}\n          BACKUP_S3_ACCESS_KEY_ID", `BACKUP_S3_BUCKET: \${{ ${expr} }}\n          BACKUP_S3_ACCESS_KEY_ID`);
      expect(text, expr).not.toBe(backup);
      expect(rules(".github/workflows/backup.yml", text), expr).toContain(expr.includes("toJSON") ? "no-secrets-dump" : "no-dynamic-secret");
    }
    expect(dynamicSecretLines("a: ${{ secrets.X }}\nb: ${{ secrets['Y'] }}\nc: ${{ inputs.secrets }}\nd: ${{ toJSON(secrets) }}\n")).toEqual([]);
    expect(dynamicSecretLines("a: 1\nb: ${{ format('{0}',\n  secrets[matrix.n]) }}\n")).toEqual([2]);
  });

  it("any job with an Environment makes the workflow a staging workflow: workflow_run and PR triggers are refused next to it", () => {
    const ci = workflow("ci.yml");
    const withEnv = ci.replace(/(\n  static:\n(?: {4}.*\n)*? {4}runs-on: [^\n]+\n)/, "$1    environment: staging-readonly\n");
    expect(withEnv, "the edit did not apply").not.toBe(ci);
    const found = ruleSet(".github/workflows/ci.yml", withEnv);
    expect(found).toContain("staging-no-pr-trigger");
    expect(found).toContain("staging-branch-only");
    expect(found).toContain("staging-exact-ref-step");
    const report = workflow("ops-report.yml").replace("  workflow_dispatch:\n", "  workflow_dispatch:\n  workflow_run:\n    workflows: [CI]\n");
    expect(ruleSet(".github/workflows/ops-report.yml", report)).toEqual(["staging-no-pr-trigger", "workflow-run-pinned"]);
  });

  it("every staging job starts with the exact-ref step; removing it, conditioning it or weakening it is refused", () => {
    for (const name of ["staging.yml", "drift.yml", "ops-report.yml", "backup.yml"]) {
      const text = workflow(name);
      const jobs = (text.match(/\n {4}environment: /g) ?? []).length;
      expect((text.match(/\n {6}- name: Exact ref check \(main or feature\/v2, case-sensitive\)\n {8}run: '\[ "\$GITHUB_REF" = "refs\/heads\/main" \] \|\| \[ "\$GITHUB_REF" = "refs\/heads\/feature\/v2" \] \|\| \{ echo/g) ?? []).length, name).toBe(jobs);
      expect(checkWorkflow(`.github/workflows/${name}`, text), name).toEqual([]);
    }
    const ops = workflow("ops-report.yml");
    const step = /      - name: Exact ref check \(main or feature\/v2, case-sensitive\)\n        run: [^\n]+\n/;
    expect(ruleSet(".github/workflows/ops-report.yml", ops.replace(step, ""))).toEqual(["staging-exact-ref-step"]);
    expect(ruleSet(".github/workflows/ops-report.yml", ops.replace("      - name: Exact ref check (main or feature/v2, case-sensitive)\n", "      - name: Exact ref check (main or feature/v2, case-sensitive)\n        if: ${{ false }}\n"))).toEqual(["staging-exact-ref-step"]);
    expect(ruleSet(".github/workflows/ops-report.yml", ops.replace("      - name: Exact ref check (main or feature/v2, case-sensitive)\n", "      - name: Exact ref check (main or feature/v2, case-sensitive)\n        continue-on-error: true\n"))).toEqual(["staging-exact-ref-step"]);
    expect(ruleSet(".github/workflows/ops-report.yml", ops.replace('= "refs/heads/feature/v2" ] ||', '== "refs/heads/feature/v2" ] ||'))).toEqual(["staging-exact-ref-step"]);
    expect(ruleSet(".github/workflows/ops-report.yml", ops.replace('exit 1; }\'', 'exit 0; }\''))).toEqual(["staging-exact-ref-step"]);
    // Only the exact two-branch form: a third branch, a pattern, one branch alone or the reverse order is refused.
    const test = '[ "$GITHUB_REF" = "refs/heads/main" ] || [ "$GITHUB_REF" = "refs/heads/feature/v2" ] ||';
    for (const weak of [
      `${test} [ "$GITHUB_REF" = "refs/heads/v2/x" ] ||`,
      '[[ "$GITHUB_REF" == refs/heads/* ]] ||',
      '[ "$GITHUB_REF" = "refs/heads/feature/v2" ] ||',
      '[ "$GITHUB_REF" = "refs/heads/feature/v2" ] || [ "$GITHUB_REF" = "refs/heads/main" ] ||',
      `${test} true ||`,
    ]) {
      const text = ops.replace(test, weak);
      expect(text, weak).not.toBe(ops);
      expect(ruleSet(".github/workflows/ops-report.yml", text), weak).toEqual(["staging-exact-ref-step"]);
    }
  });

  it("the exact-ref step is case-sensitive where GitHub's == is not: Feature/V2 passes the if: but fails the step", () => {
    const line = /\n {8}run: '(\[ "\$GITHUB_REF" = [^\n]+)'\n/.exec(workflow("backup.yml"))?.[1];
    expect(line).toBeDefined();
    const step = (ref: string) => spawnSync("bash", ["-e", "-c", line!], { encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_REF: ref, NODE_ENV: "test" } });
    for (const ref of ["refs/heads/main", "refs/heads/feature/v2"]) expect(step(ref).status, ref).toBe(0);
    for (const ref of ["refs/heads/Main", "refs/heads/main-x", "refs/tags/main", "main", "", "refs/heads/Feature/V2", "refs/heads/FEATURE/v2", "refs/heads/feature/v2-x", "refs/tags/feature/v2"]) {
      const r = step(ref);
      expect(r.status, ref).toBe(1);
      expect(r.stderr).toContain("wrong ref");
    }
    // The job `if:` alone would have let the mixed-case branch through (GitHub compares strings case-insensitively).
    expect(evaluateIf(STAGING_REFS, { github: { ref: "refs/heads/Feature/V2" } })).toBe(true);
  });

  it("backup-alert.yml: each pinned condition is required and a top-level || is refused", () => {
    const alert = workflow("backup-alert.yml");
    expect(checkWorkflow(".github/workflows/backup-alert.yml", alert)).toEqual([]);
    for (const [label, cut] of [
      ["path", "github.event.workflow_run.path == '.github/workflows/backup.yml'\n      && "],
      ["repository", "\n      && github.event.workflow_run.head_repository.full_name == github.repository"],
      ["event", "\n      && contains(fromJSON('[\"schedule\",\"workflow_dispatch\"]'), github.event.workflow_run.event)"],
    ]) {
      const text = alert.replace(cut, "");
      expect(text, label).not.toBe(alert);
      const found = checkWorkflow(".github/workflows/backup-alert.yml", text);
      expect(found.map((f) => f.rule), label).toEqual(["workflow-run-pinned"]);
    }
    const widened = alert.replace(`'["schedule","workflow_dispatch"]'`, `'["schedule","workflow_dispatch","pull_request_review"]'`);
    expect(ruleSet(".github/workflows/backup-alert.yml", widened)).toEqual(["workflow-run-pinned"]);
    const or = alert.replace("&& github.event.workflow_run.conclusion != 'skipped' }}", "&& github.event.workflow_run.conclusion != 'skipped' || github.actor == 'x' }}");
    expect(checkWorkflow(".github/workflows/backup-alert.yml", or).map((f) => f.message)).toEqual([expect.stringContaining("top-level `||`")]);
  });

  describe("backup-alert.yml against a fork PR's spoofed 'Staging backup' run (review C L-2)", () => {
    const alert = workflow("backup-alert.yml");
    const ifExpr = /\n {4}if: >-\n((?: {6}[^\n]*\n)+)/.exec(alert)![1].split("\n").map((l) => l.trim()).join(" ").trim();
    const script = /\n {8}run: \|\n((?: {10}[^\n]*\n?)+)/.exec(alert)![1].split("\n").map((l) => l.slice(10)).join("\n");
    const repo = "clinicos/clinicOS";
    const genuine = {
      path: ".github/workflows/backup.yml",
      head_repository: { full_name: repo },
      event: "schedule",
      head_branch: "feature/v2",
      conclusion: "failure",
      html_url: "https://github.com/clinicos/clinicOS/actions/runs/1",
    };
    const ctx = (run: Record<string, unknown>) => ({ github: { repository: repo, event: { workflow_run: run } } });

    /** Runs the step's script with a recording `gh` (no network) the way the job's env would pass the event. */
    function runStep(run: typeof genuine) {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "fake-gh-"));
      const log = path.join(bin, "gh.log");
      try {
        fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in "issue list") echo '[]' ;; esac\n`, { mode: 0o755 });
        const r = spawnSync("bash", ["-e", "-c", script], {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            GH_REPO: repo,
            RUN_URL: run.html_url,
            CONCLUSION: run.conclusion,
            WF_PATH: run.path,
            HEAD_BRANCH: run.head_branch,
            HEAD_REPO: run.head_repository.full_name,
            RUN_EVENT: run.event,
            NODE_ENV: "test",
          },
        });
        return { status: r.status, stderr: r.stderr, gh: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
      } finally {
        fs.rmSync(bin, { recursive: true, force: true });
      }
    }

    it("a genuine failed scheduled or dispatched run of backup.yml opens the issue, from either staging branch", () => {
      expect(evaluateIf(ifExpr, ctx(genuine))).toBe(true);
      const onMain = { ...genuine, head_branch: "main" };
      expect(evaluateIf(ifExpr, ctx(onMain))).toBe(true);
      expect(runStep(onMain)).toMatchObject({ status: 0, stderr: "", gh: expect.stringContaining("issue create --title Staging backup failing") });
      expect(evaluateIf(ifExpr, ctx({ ...genuine, event: "workflow_dispatch", conclusion: "timed_out" }))).toBe(true);
      const r = runStep(genuine);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.gh).toContain('issue create --title Staging backup failing');
      expect(evaluateIf(ifExpr, ctx({ ...genuine, conclusion: "success" }))).toBe(false);
    });

    it.each([
      ["a fork PR's copy under pull_request_review (fork branch named feature/v2)", { head_repository: { full_name: "attacker/clinicOS" }, event: "pull_request_review" }],
      ["the same from a branch of this repository under pull_request_review_comment", { event: "pull_request_review_comment" }],
      ["a workflow at another path that copies the name", { path: ".github/workflows/fake-backup.yml" }],
      ["a fork's run of the real file path under workflow_dispatch", { head_repository: { full_name: "attacker/clinicOS" }, event: "workflow_dispatch" }],
      ["a pull_request run", { event: "pull_request" }],
      ["another branch", { head_branch: "v2/some-branch" }],
    ])("refuses %s at the job condition", (_label, spoof) => {
      expect(evaluateIf(ifExpr, ctx({ ...genuine, ...spoof }))).toBe(false);
    });

    it.each([
      ["a mixed-case branch Feature/V2", { head_branch: "Feature/V2" }],
      ["a mixed-case branch Main", { head_branch: "Main" }],
      ["a mixed-case workflow path", { path: ".github/workflows/Backup.yml" }],
      ["a mixed-case repository owner", { head_repository: { full_name: "Clinicos/clinicOS" } }],
    ])("%s passes GitHub's case-insensitive if: but the step refuses it and opens nothing", (_label, spoof) => {
      const run = { ...genuine, ...spoof } as typeof genuine;
      expect(evaluateIf(ifExpr, ctx(run))).toBe(true);
      const r = runStep(run);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("not a main or feature/v2 run of this repository's backup.yml");
      expect(r.gh).toBe("");
    });
  });
});

/**
 * A small evaluator for the expression forms the pinned `if:` conditions use, with GitHub's semantics: string `==` and
 * `!=` ignore case, `&&` / `||` / parentheses, `contains(fromJSON('[…]'), x)` (case-insensitive), dotted context paths.
 */
function evaluateIf(expr: string, context: Record<string, unknown>): boolean {
  const src = expr.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, "$1");
  const tokens = [...src.matchAll(/\s*('(?:[^']|'')*'|&&|\|\||==|!=|[(),]|[A-Za-z_][A-Za-z0-9_.-]*)/gy)].map((m) => m[1]);
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const resolve = (p: string): unknown => p.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), context);
  const eq = (a: unknown, b: unknown) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
  function primary(): unknown {
    const t = next();
    if (t === "(") {
      const v = or();
      next();
      return v;
    }
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (t === "contains" || t === "fromJSON") {
      next(); // (
      const args: unknown[] = [or()];
      while (peek() === ",") {
        next();
        args.push(or());
      }
      next(); // )
      if (t === "fromJSON") return JSON.parse(String(args[0]));
      const [hay, needle] = args;
      return Array.isArray(hay) ? hay.some((h) => eq(h, needle)) : String(hay).toLowerCase().includes(String(needle).toLowerCase());
    }
    if (t === "true" || t === "false") return t === "true";
    return resolve(t);
  }
  function comparison(): unknown {
    const left = primary();
    if (peek() === "==" || peek() === "!=") {
      const op = next();
      const right = primary();
      return op === "==" ? eq(left, right) : !eq(left, right);
    }
    return left;
  }
  function and(): unknown {
    let v = comparison();
    while (peek() === "&&") {
      next();
      const r = comparison();
      v = Boolean(v) && Boolean(r);
    }
    return v;
  }
  function or(): unknown {
    let v = and();
    while (peek() === "||") {
      next();
      const r = and();
      v = Boolean(v) || Boolean(r);
    }
    return v;
  }
  const result = or();
  if (i !== tokens.length) throw new Error(`evaluateIf: could not parse ${src}`);
  return Boolean(result);
}

/**
 * R4 (PR-1 lane A1): every Playwright step runs inside the digest-pinned image through scripts/ci/playwright-image.mjs,
 * and no e2e path installs OS packages (no apt/apt-get, no `playwright install` with or without `--with-deps`, no
 * `install-deps`). A job is an e2e path when any of its non-comment lines runs Playwright (`playwright test`,
 * `npm run e2e:*` other than `e2e:build`, `npm run perf:lhci|latency|roundtrips`) or the image script.
 */
const APT_OR_BROWSER_INSTALL = /\bapt(?:-get)?\b|\binstall-deps\b|--with-deps|\bplaywright(?:@[\w.-]+)?\s+install\b|\bdpkg\b/;
/** Every npm script whose body runs Playwright (read from package.json, so a new script is covered without editing this test). */
const PLAYWRIGHT_SCRIPTS = Object.entries(
  (JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts
)
  .filter(([, body]) => /\bplaywright\s+test\b/.test(body))
  .map(([name]) => name);
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const RUNS_PLAYWRIGHT = new RegExp(
  [
    String.raw`\bplaywright(?:@[\w.-]+)?\s+test\b`,
    String.raw`\bnpm\s+(?:run|run-script)\s+"?\$SCRIPT"?`,
    String.raw`\bnpm\s+(?:run|run-script)\s+"?(?:${PLAYWRIGHT_SCRIPTS.map(escapeRe).join("|")})"?(?![\w:-])`,
  ].join("|")
);
const IMAGE_RUN = "node scripts/ci/playwright-image.mjs run -- ";
/** A Playwright command must BE the image run (the `run:` value starts with it), not merely contain it. */
const IMAGE_RUN_LINE = new RegExp(String.raw`^\s*(?:-\s+)?run:\s+${escapeRe(IMAGE_RUN)}[^&|;]*$`);

/** Job name -> its lines with full-line comments dropped (block-style workflows: jobs at two spaces under `jobs:`). */
function jobsOf(text: string): Map<string, string[]> {
  const jobs = new Map<string, string[]>();
  let inJobs = false;
  let current: string | null = null;
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) {
      inJobs = line.startsWith("jobs:");
      current = null;
      continue;
    }
    if (!inJobs) continue;
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      jobs.set(current, []);
      continue;
    }
    if (current && !/^\s*#/.test(line)) jobs.get(current)!.push(line);
  }
  return jobs;
}

/** Problems for one workflow: an apt/browser install in an e2e job, or a Playwright command outside the image. */
function playwrightContainerProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  for (const [job, lines] of jobsOf(text)) {
    const e2e = lines.some((l) => RUNS_PLAYWRIGHT.test(l) || l.includes("playwright-image.mjs"));
    if (!e2e) continue;
    for (const l of lines) {
      if (APT_OR_BROWSER_INSTALL.test(l)) problems.push(`${file} ${job}: OS/browser install step: ${l.trim()}`);
      if (RUNS_PLAYWRIGHT.test(l) && !IMAGE_RUN_LINE.test(l)) {
        problems.push(`${file} ${job}: Playwright runs outside the pinned image: ${l.trim()}`);
      }
    }
    if (!lines.some((l) => l.includes("node scripts/ci/playwright-image.mjs pull"))) {
      problems.push(`${file} ${job}: no pinned-image pull step`);
    }
  }
  return problems;
}

describe("workflow policy: Playwright in the digest-pinned container, no apt in any e2e path (R4)", () => {
  it("ci.yml and nightly.yml pass, and the scan finds every Playwright job", () => {
    for (const name of ["ci.yml", "nightly.yml"]) expect(playwrightContainerProblems(name, workflow(name))).toEqual([]);
    const e2eJobs = (name: string) =>
      [...jobsOf(workflow(name))].filter(([, lines]) => lines.some((l) => l.includes(IMAGE_RUN))).map(([job]) => job);
    expect(e2eJobs("ci.yml").sort()).toEqual(["e2e-latency", "e2e-shard", "e2e-smoke"]);
    expect(e2eJobs("nightly.yml").sort()).toEqual(["design", "e2e-nightly-shard", "latency", "lhci", "m0-baseline", "sw-update"]);
  });

  it("no workflow file installs Playwright browsers or their OS packages anywhere", () => {
    for (const name of fs.readdirSync(path.join(ROOT, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f))) {
      for (const [job, lines] of jobsOf(workflow(name))) {
        for (const l of lines) expect(/--with-deps|\binstall-deps\b|\bplaywright\s+install\b/.test(l), `${name} ${job}: ${l.trim()}`).toBe(false);
      }
    }
  });

  it("the required checks and the shard, merge and flaky gates are unchanged", () => {
    const ci = workflow("ci.yml");
    for (const name of ["static", "security", "test", "build", "e2e"]) expect(ci).toMatch(new RegExp(`^ {4}name: ${name}$`, "m"));
    expect(ci).toMatch(/^ {8}shard: \[1, 2, 3, 4, 5, 6\]$/m);
    expect(ci).toContain("--shard=\"$SHARD/6\" --reporter=list,blob --global-timeout=2700000");
    expect(ci).toContain("npx playwright merge-reports --config playwright.merge.config.ts all-blob-reports");
    expect(ci).toContain("node scripts/ci/playwright-summary.mjs playwright-report/results.json");
    expect(ci).toContain("node scripts/ci/assert-playwright-report.mjs playwright-report/results.json");
    expect(ci).toContain("needs: [changes, e2e-smoke, e2e-shard, e2e-latency]");
  });

  it("tiered checks (PO 2026-12-25): a flaky smoke test fails the PR; nightly runs every CI lane and reports its failure", () => {
    const smoke = jobsOf(workflow("ci.yml")).get("e2e-smoke")!.join("\n");
    expect(smoke).toContain("npm run e2e:smoke -- --fail-on-flaky-tests");
    expect(smoke).toContain("assert-playwright-report.mjs playwright-report/results.json --smoke");
    const nightly = jobsOf(workflow("nightly.yml"));
    expect(nightly.get("ci-full")!.join("\n")).toContain("uses: ./.github/workflows/ci.yml");
    const reporter = nightly.get("report-failure")!.join("\n");
    expect(reporter).toMatch(/needs: \[already-green, ci-full, /);
    // Every job of the workflow reaches the reporter (the shards through their gate), and a job stopped at its time limit counts.
    const needs = reporter.match(/needs: \[([^\]]*)\]/)![1].split(",").map((n) => n.trim());
    expect([...nightly.keys()].filter((job) => job !== "report-failure" && job !== "e2e-nightly-shard").sort()).toEqual([...needs].sort());
    expect(reporter).toContain("contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled')");
  });

  it("the nightly device lane is sharded like the PR lane, and its gate fails unless every shard passed", () => {
    const nightly = jobsOf(workflow("nightly.yml"));
    const shard = nightly.get("e2e-nightly-shard")!.join("\n");
    expect(shard).toContain("shard: [1, 2, 3, 4, 5, 6]");
    expect(shard).toContain('npm run e2e:nightly -- --shard="$SHARD/6" --reporter=list,blob');
    // ci-full merges every `blob-report-*` artifact of the same run: the nightly shards must not match it.
    expect(shard).toContain("name: nightly-blob-${{ matrix.shard }}");
    const gate = nightly.get("e2e-nightly")!.join("\n");
    expect(gate).toContain("needs: [already-green, e2e-nightly-shard]");
    expect(gate).toContain("pattern: nightly-blob-*");
    expect(gate).toContain("SHARDS: ${{ needs.e2e-nightly-shard.result }}");
    expect(gate).toContain("assert-playwright-report.mjs playwright-report/results.json --nightly");
  });

  it("nightly: every job with a local stack, and the job that merges their reports, runs on HEAVY_RUNNER; no other job does", () => {
    const heavy = "runs-on: ${{ vars.HEAVY_RUNNER || 'ubuntu-24.04' }}";
    const jobs = jobsOf(workflow("nightly.yml"));
    const onHeavy = [...jobs].filter(([, lines]) => lines.join("\n").includes(heavy)).map(([job]) => job);
    const withStack = [...jobs].filter(([, lines]) => lines.join("\n").includes("supabase start")).map(([job]) => job);
    expect(onHeavy.sort()).toEqual([...withStack, "e2e-nightly"].sort());
  });

  it("nightly: a skipped night skips all but the two cheap jobs and never reports; the lookup failing, or a run by hand, runs everything", () => {
    const jobs = jobsOf(workflow("nightly.yml"));
    const conditionOf = (job: string) => jobs.get(job)!.join("\n").match(/^ {4}if: \$\{\{ (.*) \}\}$/m)![1];
    const always = ["already-green", "audit-full", "staging-migrate-stall", "m0-baseline", "report-failure"];
    for (const job of jobs.keys()) {
      if (always.includes(job)) expect(conditionOf(job), job).not.toContain("skip");
      // `!= 'true'`: an empty output (the lookup job failed or was cut off) runs the job; `!cancelled()` lets it start after that failure.
      else expect(conditionOf(job), job).toBe("!cancelled() && needs.already-green.outputs.skip != 'true' && (inputs.lane || 'nightly') == 'nightly'");
    }
    const lookup = jobs.get("already-green")!.join("\n");
    expect(lookup).not.toMatch(/: write\b/);
    // The reporter reacts to failures and time limits only: a skipped job's result is neither. Nothing here closes an issue.
    expect(conditionOf("report-failure")).toBe("!cancelled() && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))");
    expect(workflow("nightly.yml")).not.toMatch(/issue close|state=closed/);
  });

  it("catches the regressions: a --with-deps install, an apt-get step, install-deps, a bare Playwright run", () => {
    const ci = workflow("ci.yml");
    const pull =
      "        run: node scripts/ci/playwright-image.mjs check && node scripts/ci/retry.mjs --attempts 3 --delay 30 -- node scripts/ci/playwright-image.mjs pull";
    expect(ci).toContain(pull);
    const withDeps = ci.replace(pull, `${pull}\n      - run: npx playwright install --with-deps chromium webkit`);
    expect(playwrightContainerProblems("ci.yml", withDeps).join("\n")).toMatch(/e2e-shard: OS\/browser install step: .*--with-deps/);
    const apt = ci.replace(pull, `${pull}\n      - run: sudo apt-get install -y libnss3`);
    expect(playwrightContainerProblems("ci.yml", apt).join("\n")).toMatch(/OS\/browser install step: .*apt-get/);
    const deps = ci.replace(pull, `${pull}\n      - run: npx playwright install-deps chromium`);
    expect(playwrightContainerProblems("ci.yml", deps).join("\n")).toMatch(/install-deps/);
    const bare = ci.replace(`${IMAGE_RUN}npm run e2e:pr`, "npm run e2e:pr");
    expect(playwrightContainerProblems("ci.yml", bare).join("\n")).toMatch(/e2e-shard: Playwright runs outside the pinned image/);
    const noPull = ci.split(pull).join("        run: echo skipped");
    expect(playwrightContainerProblems("ci.yml", noPull).join("\n")).toMatch(/no pinned-image pull step/);
    // A Playwright run chained after the image run, a run-script spelling, and a versioned npx all count.
    const chained = ci.replace(`${IMAGE_RUN}npm run e2e:pr`, `${IMAGE_RUN}true && npm run e2e:pr`);
    expect(playwrightContainerProblems("ci.yml", chained).join("\n")).toMatch(/e2e-shard: Playwright runs outside the pinned image/);
    const runScript = ci.replace(`${IMAGE_RUN}npm run e2e:pr`, "npm run-script e2e:pr");
    expect(playwrightContainerProblems("ci.yml", runScript).join("\n")).toMatch(/Playwright runs outside the pinned image/);
    const versioned = ci.replace(`${IMAGE_RUN}npx playwright test`, "npx playwright@1.63.0 test");
    expect(playwrightContainerProblems("ci.yml", versioned).join("\n")).toMatch(/e2e-latency: Playwright runs outside the pinned image/);
  });
});

/**
 * Environments plan C4 (PO decisions 2026-12-21 and 2026-12-25: merges update staging; main -> demo and production, each
 * started by hand behind a reviewer-gated Environment). Each regression is applied to the committed production.yml or
 * demo.yml and must be refused by name.
 */
describe("workflow policy: production and demo from main (environments plan C4)", () => {
  const prod = workflow("production.yml");
  const demo = workflow("demo.yml");
  const P = ".github/workflows/production.yml";
  const D = ".github/workflows/demo.yml";
  const rulesOf = (file: string, text: string) => [...new Set(rules(file, text))].sort();
  const once = (text: string, from: string | RegExp, to: string) => {
    const out = text.replace(from, to);
    expect(out, `pattern not found: ${String(from)}`).not.toBe(text);
    return out;
  };

  it("the committed production.yml, demo.yml and demo-alert.yml pass", () => {
    expect(checkWorkflow(P, prod)).toEqual([]);
    expect(checkWorkflow(D, demo)).toEqual([]);
    expect(checkWorkflow(".github/workflows/demo-alert.yml", workflow("demo-alert.yml"))).toEqual([]);
  });

  it("a production job that runs from feature/v2 is refused twice: the if: and the exact-ref step", () => {
    const fromFeature = prod.replaceAll("github.ref == 'refs/heads/main'", "github.ref == 'refs/heads/feature/v2'");
    expect(rulesOf(P, fromFeature)).toEqual(["main-only"]);
    const stepToo = fromFeature.replaceAll('[ "$GITHUB_REF" = "refs/heads/main" ]', '[ "$GITHUB_REF" = "refs/heads/feature/v2" ]');
    expect(rulesOf(P, stepToo)).toEqual(["main-exact-ref-step", "main-only"]);
    // Nor with the two-branch form staging uses: production and demo stay main-only.
    const twoBranches = prod.replaceAll("github.ref == 'refs/heads/main'", STAGING_REFS);
    expect(rulesOf(P, twoBranches)).toEqual(["main-only"]);
    const twoBranchStep = prod.replaceAll('[ "$GITHUB_REF" = "refs/heads/main" ] ||', '[ "$GITHUB_REF" = "refs/heads/main" ] || [ "$GITHUB_REF" = "refs/heads/feature/v2" ] ||');
    expect(twoBranchStep).not.toBe(prod);
    expect(rulesOf(P, twoBranchStep)).toEqual(["main-exact-ref-step"]);
    const demoStep = once(demo, '[ "$GITHUB_REF" = "refs/heads/main" ] ||', '[ "$GITHUB_REF" = "refs/heads/main" ] || [ "$GITHUB_REF" = "refs/heads/feature/v2" ] ||');
    expect(rulesOf(D, demoStep)).toEqual(["main-exact-ref-step"]);
  });

  it("a top-level || after the main check is refused", () => {
    const text = once(prod, "github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && inputs.task == 'reference-data'", "github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && inputs.task == 'reference-data' || true");
    expect(rulesOf(P, text)).toEqual(["main-only"]);
  });

  it("a production or demo job that is not started by hand is refused (push or schedule)", () => {
    const pushed = once(prod, "on:\n  workflow_dispatch:\n", "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n").replaceAll(
      "github.event_name == 'workflow_dispatch' && ",
      "",
    );
    expect(rulesOf(P, pushed)).toEqual(["main-dispatch-only"]);
    const scheduled = demo.replace(/(\n  reset:\n[\s\S]*?)github\.event_name == 'workflow_dispatch'/, "$1github.event_name == 'schedule'");
    expect(scheduled).not.toBe(demo);
    expect(rulesOf(D, scheduled)).toEqual(["main-dispatch-only"]);
  });

  it("a PR trigger next to the production Environments is refused", () => {
    expect(rulesOf(P, once(prod, "on:\n", "on:\n  pull_request:\n"))).toEqual(["staging-no-pr-trigger"]);
  });

  it("migrate without its read-only plan, or a plan in the reviewed Environment, is refused", () => {
    expect(rulesOf(P, once(prod, "    needs: plan\n", ""))).toEqual(["staging-plan-before-migrate"]);
    expect(rulesOf(P, once(prod, "environment: production-readonly", "environment: production"))).toContain("staging-plan-before-migrate");
    expect(rulesOf(D, once(demo, "environment: demo-readonly", "environment: demo"))).toContain("staging-plan-before-migrate");
  });

  it("a write credential in production-readonly or demo-readonly is refused", () => {
    const text = once(prod, "PRODUCTION_DB_URL_RO: ${{ secrets.PRODUCTION_DB_URL_RO }}", "PRODUCTION_DB_URL_RO: ${{ secrets.PRODUCTION_DB_URL }}");
    expect(rulesOf(P, text)).toEqual(["release-plan-step", "staging-readonly-secrets-ro"]);
    const demoText = demo.replace(/(\n  plan:[\s\S]*?)secrets\.DEMO_DB_URL_RO/, "$1secrets.DEMO_SECRET_KEY");
    expect(rulesOf(D, demoText)).toEqual(["release-plan-step", "staging-readonly-secrets-ro"]);
  });

  it("secrets stay in their family: no staging or demo secret in production, no production secret anywhere else", () => {
    expect(rulesOf(P, once(prod, "${{ secrets.PRODUCTION_SECRET_KEY }}", "${{ secrets.STAGING_SECRET_KEY }}"))).toEqual(["environment-family"]);
    expect(rulesOf(P, once(prod, "${{ secrets.PRODUCTION_SECRET_KEY }}", "${{ secrets.DEMO_SECRET_KEY }}"))).toEqual(["environment-family"]);
    expect(rulesOf(D, once(demo, "DEMO_SECRET_KEY: ${{ secrets.DEMO_SECRET_KEY }}", "DEMO_SECRET_KEY: ${{ secrets.PRODUCTION_SECRET_KEY }}"))).toEqual(["environment-family"]);
    const staging = once(workflow("staging.yml"), "${{ secrets.STAGING_SECRET_KEY }}", "${{ secrets.PRODUCTION_SECRET_KEY }}");
    expect(rulesOf(".github/workflows/staging.yml", staging)).toEqual(["environment-family"]);
  });

  it("a production secret in a job without an Environment is refused like a staging one", () => {
    const text = prod.replace(/(\n  reference-data:\n[\s\S]*?)    environment: production\n/, "$1");
    expect(text).not.toBe(prod);
    expect(rulesOf(P, text)).toContain("staging-secret-needs-environment");
  });

  it("one workflow serves one family: a staging job inside production.yml is refused", () => {
    const text = once(prod, "    environment: production-readonly\n", "    environment: staging-readonly\n");
    expect(rulesOf(P, text)).toEqual(expect.arrayContaining(["environment-family", "staging-plan-before-migrate"]));
  });

  it("an Environment job never checks out another commit (ref:) - except demo-reset, which must check out main", () => {
    const pinned = once(prod, "          fetch-depth: 0\n", "          fetch-depth: 0\n          ref: feature/v2\n");
    expect(rulesOf(P, pinned)).toEqual(["checkout-ref"]);
    expect(rulesOf(D, once(demo, "          ref: refs/heads/main\n", ""))).toEqual(["demo-reset-scope"]);
    expect(rulesOf(D, once(demo, "          ref: refs/heads/main\n", "          ref: main\n"))).toEqual(["demo-reset-scope"]);
  });

  it("demo-reset: only demo.yml, only on its schedule, never with a write database URL", () => {
    expect(rulesOf(".github/workflows/other.yml", demo)).toContain("demo-reset-scope");
    const dispatched = once(demo, "github.event_name == 'schedule' && vars.DEMO_RESET_ENABLED", "github.event_name == 'workflow_dispatch' && vars.DEMO_RESET_ENABLED");
    expect(rulesOf(D, dispatched)).toEqual(["demo-reset-scope"]);
    const writer = demo.replace(/(\n  scheduled-reset:[\s\S]*?)DEMO_DB_URL_RO: \$\{\{ secrets\.DEMO_DB_URL_RO \}\}/, "$1DEMO_DB_URL_RO: ${{ secrets.DEMO_DB_URL }}");
    expect(writer).not.toBe(demo);
    expect(rulesOf(D, writer)).toEqual(["demo-release-code", "demo-reset-scope"]);
    // The reset runs on the default branch, whichever of the two it is: another form is refused.
    const otherBranch = once(demo, `${STAGING_REFS} && github.event_name == 'schedule'`, "github.ref == 'refs/heads/v2/x' && github.event_name == 'schedule'");
    expect(rulesOf(D, otherBranch)).toEqual(["staging-branch-only"]);
  });

  it("an unknown or variant Environment name is still refused", () => {
    expect(rulesOf(P, once(prod, "environment: production-readonly", "environment: Production-Readonly"))).toContain("environment-known");
    expect(rulesOf(P, once(prod, "environment: production-readonly", "environment: prod"))).toContain("environment-known");
  });

  // Security review of the C4 change (M2, M3, L1-L3): forms GitHub accepts that the line scans used to miss.
  const RESET_STEP = "      - name: Demo clinics (reset for today)\n        env:\n";
  it("M2: an escape in a double-quoted scalar is refused (GitHub decodes it before evaluating)", () => {
    expect(rulesOf(D, once(demo, RESET_STEP, `${RESET_STEP}          A: "\\x24{{ secrets.DEMO_DB_URL }}"\n`))).toEqual(["parseable-yaml"]);
    expect(rulesOf(P, once(prod, "on:\n  workflow_dispatch:", 'on: ["pull_request_targe\\x74"]\nx:\n  workflow_dispatch:'))).toEqual(["parseable-yaml"]);
  });

  it("M3: secret names are matched case-insensitively", () => {
    expect(rulesOf(D, once(demo, RESET_STEP, `${RESET_STEP}          B: \${{ Secrets.DEMO_DB_URL }}\n`))).toEqual(["demo-reset-scope"]);
    const ro = once(prod, "PRODUCTION_DB_URL_RO: ${{ secrets.PRODUCTION_DB_URL_RO }}", "PRODUCTION_DB_URL_RO: ${{ SECRETS.PRODUCTION_DB_URL }}");
    expect(rulesOf(P, ro)).toContain("staging-readonly-secrets-ro");
    expect(rulesOf(D, once(demo, RESET_STEP, `${RESET_STEP}          C: \${{ secrets.production_secret_key }}\n`))).toContain("environment-family");
  });

  it("L1: an `if:` with text or a second expression around the guard is refused", () => {
    const cond = "if: ${{ github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && inputs.task == 'reference-data' }}";
    expect(rulesOf(P, once(prod, cond, `${cond.replace(" }}", " && false }}")} \${{ true }}`))).toEqual(["main-dispatch-only", "main-only"]);
  });

  it("L2: defaults, GITHUB_* env and status-function steps with scripts are refused in Environment jobs", () => {
    expect(rulesOf(P, once(prod, "    environment: production\n", "    environment: production\n    defaults:\n      run:\n        shell: bash\n"))).toEqual(["environment-job-hardening"]);
    expect(rulesOf(P, once(prod, "          FIRST_RUN: ${{ inputs.first_run }}\n", "          FIRST_RUN: ${{ inputs.first_run }}\n          GITHUB_REF: refs/heads/main\n"))).toEqual(["environment-job-hardening", "release-plan-step"]);
    expect(rulesOf(D, once(demo, RESET_STEP, "      - name: after\n        if: ${{ always() }}\n        run: echo hi\n" + RESET_STEP))).toEqual(["environment-job-hardening"]);
  });

  it("L3: local actions, another repository and containers are refused in Environment jobs", () => {
    const co = "          persist-credentials: false\n          ref: refs/heads/main\n";
    expect(rulesOf(D, once(demo, co, `${co}          repository: someone/fork\n`))).toEqual(["environment-job-hardening"]);
    expect(rulesOf(D, once(demo, RESET_STEP, "      - uses: ./.github/actions/x\n" + RESET_STEP))).toEqual(["environment-job-hardening"]);
    expect(rulesOf(D, once(demo, "    environment: demo-reset\n", "    environment: demo-reset\n    container: node:22\n"))).toEqual(["environment-job-hardening"]);
  });
});

/**
 * One long-lived branch (PO 2026-12-25). While main and feature/v2 both exist, staging.yml's own conditions are evaluated
 * as GitHub evaluates them: only the repository's default branch migrates, seeds or re-checks staging.
 */
describe("staging.yml during the move from feature/v2 to main", () => {
  const text = workflow("staging.yml");
  const S = ".github/workflows/staging.yml";
  const jobIf = (job: string) => new RegExp(`\\n {2}${job}:\\n(?: {4}[^\\n]*\\n)*? {4}if: ([^\\n]+)\\n`).exec(text)![1];
  const jobs = { migrate: ["plan", "migrate"], seed: ["seed"], recheck: ["auth00-recheck"] };
  const runs = (job: string, branch: string, defaultBranch: string, event: string, task?: string) =>
    evaluateIf(jobIf(job), {
      github: { ref: `refs/heads/${branch}`, ref_name: branch, event_name: event, event: { repository: { default_branch: defaultBranch } } },
      inputs: { task },
    });

  it("a push or a dispatch acts from the default branch only, so the merge of feature/v2 into main migrates nothing twice", () => {
    for (const [active, other] of [["feature/v2", "main"], ["main", "feature/v2"]]) {
      for (const job of jobs.migrate) {
        expect(runs(job, active, active, "push"), `${job} ${active}`).toBe(true);
        expect(runs(job, active, active, "workflow_dispatch", "migrate"), `${job} ${active}`).toBe(true);
        expect(runs(job, other, active, "push"), `${job} ${other}`).toBe(false);
        expect(runs(job, other, active, "workflow_dispatch", "migrate"), `${job} ${other}`).toBe(false);
      }
      for (const [task, names] of [["seed", jobs.seed], ["recheck", jobs.recheck]] as const) {
        for (const job of names) {
          expect(runs(job, active, active, "workflow_dispatch", task), `${job} ${active}`).toBe(true);
          expect(runs(job, other, active, "workflow_dispatch", task), `${job} ${other}`).toBe(false);
          expect(runs(job, active, active, "push"), `${job} push`).toBe(false);
        }
      }
    }
  });

  it("no other branch runs a job, even as the default branch", () => {
    for (const job of Object.values(jobs).flat()) {
      for (const task of ["migrate", "seed", "recheck"]) expect(runs(job, "v2/x", "v2/x", "workflow_dispatch", task), job).toBe(false);
    }
  });

  it("a push starts it from exactly main and feature/v2; a run of the inactive branch cannot drop a queued migration", () => {
    expect(text).toContain("  push:\n    branches: [main, feature/v2]\n");
    const group = /\nconcurrency:\n(?: +#[^\n]*\n)* {2}group: \$\{\{ (.+) && 'staging' \|\| format\('staging-inactive-\{0\}', github\.ref_name\) \}\}\n {2}cancel-in-progress: false\n/.exec(text);
    expect(group?.[1]).toBe("github.ref_name == github.event.repository.default_branch");
  });

  it("a job of the reviewed staging Environment without the default-branch condition is refused", () => {
    const active = " && github.ref_name == github.event.repository.default_branch";
    for (const job of ["migrate", "seed", "auth00-recheck"]) {
      const cut = text.replace(jobIf(job), jobIf(job).replace(active, ""));
      const found = checkWorkflow(S, job === "migrate" ? text.replaceAll(jobIf(job), jobIf(job).replace(active, "")) : cut);
      // plan and migrate share one condition, and both are named.
      expect(found.map((f) => f.rule), job).toEqual(job === "migrate" ? ["staging-active-branch", "staging-active-branch"] : ["staging-active-branch"]);
      expect(found.at(-1)!.message).toContain(`job \`${job}\``);
    }
    const either = text.replaceAll(active, " && (github.ref_name == github.event.repository.default_branch || github.event_name == 'push')");
    expect([...new Set(rules(S, either))]).toEqual(["staging-active-branch"]);
  });
});

/**
 * PR #111 review (2026-12-25): required reviewers do not exist on a private repository of a GitHub Team organisation, so
 * the workflows carry the gates. Each gate is removed or weakened in the committed file and must be refused by name.
 */
describe("workflow policy: the gates of a hand-started write (PR #111 review)", () => {
  const prod = workflow("production.yml");
  const demo = workflow("demo.yml");
  const staging = workflow("staging.yml");
  const ruleSet = (name: string, text: string) => [...new Set(rules(`.github/workflows/${name}`, text))].sort();
  /** One job's text replaced by `edit(job)`; fails when the edit changes nothing. */
  const inJob = (text: string, job: string, edit: (t: string) => string) => {
    const m = new RegExp(`\\n {2}${job}:\\n(?: {4}.*\\n| *\\n)*`).exec(text)!;
    const out = edit(m[0]);
    expect(out, `${job}: the edit did not apply`).not.toBe(m[0]);
    return text.slice(0, m.index) + out + text.slice(m.index + m[0].length);
  };
  const step = (text: string, run: string) => {
    const at = text.indexOf(run);
    expect(at, run).toBeGreaterThan(-1);
    const start = text.lastIndexOf("\n      - ", at) + 1;
    return text.slice(start, text.indexOf("\n", at) + 1);
  };
  const cut = (run: string) => (t: string) => t.replace(step(t, run), "");
  /** The guard step moved to the end of the job (after the secrets). */
  const last = (run: string) => (t: string) => `${t.replace(step(t, run), "").trimEnd()}\n${step(t, run)}\n`;
  const CONFIRM = '[ "$CONFIRM" = "$GITHUB_SHA" ]';
  const GREEN = "run: node scripts/release/green-run.mjs";
  const PENDING = '[ "$PENDING" = "0" ]';
  const RELEASE = "run: node scripts/demo/use-release.mjs";
  const WRITES: [string, string, string][] = [
    ["production.yml", prod, "migrate"],
    ["production.yml", prod, "reference-data"],
    ["demo.yml", demo, "migrate"],
    ["demo.yml", demo, "seed-first-run"],
    ["demo.yml", demo, "reset"],
    ["demo.yml", demo, "reference-data"],
  ];

  it.each(WRITES)("%s: %#: the typed confirmation and the green run cannot be removed, moved, conditioned or faked (%#)", (name, text, job) => {
    for (const [guard, rule] of [[CONFIRM, "release-confirm"], [GREEN, "release-green-run"]]) {
      expect(ruleSet(name, inJob(text, job, cut(guard))), `${job} without ${guard}`).toEqual([rule]);
      expect(ruleSet(name, inJob(text, job, last(guard))), `${job} late ${guard}`).toEqual([rule]);
      for (const extra of ["if: ${{ inputs.task != 'migrate' }}", "continue-on-error: true", "shell: sh"]) {
        expect(ruleSet(name, inJob(text, job, (t) => t.replace(step(t, guard), `${step(t, guard)}        ${extra}\n`))), `${job} ${extra}`).toEqual([rule]);
      }
    }
    expect(ruleSet(name, inJob(text, job, (t) => t.replace("CONFIRM: ${{ inputs.confirm }}", "CONFIRM: ${{ github.sha }}")))).toEqual(["release-confirm"]);
    expect(ruleSet(name, inJob(text, job, (t) => t.replace(`${CONFIRM} ||`, '[ -n "$CONFIRM" ] ||')))).toEqual(["release-confirm"]);
    expect(ruleSet(name, inJob(text, job, (t) => t.replace(GREEN, `${GREEN} || true`)))).toEqual(["release-green-run"]);
  });

  it("the typed commit is compared exactly by the shell: a prefix, another case, a space or nothing is refused", () => {
    const line = /run: '(\[ "\$CONFIRM" = "\$GITHUB_SHA" \][^\n]+)'\n/.exec(prod)![1];
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const ok = (confirm: string) => spawnSync("bash", ["-e", "-c", line], { encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_SHA: sha, CONFIRM: confirm, NODE_ENV: "test" } }).status;
    expect(ok(sha)).toBe(0);
    for (const bad of ["", sha.slice(0, 7), sha.toUpperCase(), `${sha} `, "*", 'x" ] || true; [ "x" = "x'] ) expect(ok(bad), bad).toBe(1);
  });

  it("seed-reset on staging asks for the typed word; a plain seed does not", () => {
    const line = /run: '(\[ "\$TASK" = "seed" \][^\n]+)'\n/.exec(staging)![1];
    const ok = (task: string, confirm: string) => spawnSync("bash", ["-e", "-c", line], { encoding: "utf8", env: { PATH: process.env.PATH, TASK: task, CONFIRM: confirm, NODE_ENV: "test" } }).status;
    expect([ok("seed", ""), ok("seed-reset", "seed-reset")]).toEqual([0, 0]);
    expect([ok("seed-reset", ""), ok("seed-reset", "yes"), ok("", "")]).toEqual([1, 1, 1]);
    expect(ruleSet("staging.yml", inJob(staging, "seed", cut('[ "$TASK" = "seed" ]')))).toEqual(["release-confirm"]);
  });

  it("production never migrates without the enforcing backup gate, before the push and with the real first_run input", () => {
    const gate = "run: node scripts/prod/backup-gate.mjs\n";
    expect(ruleSet("production.yml", inJob(prod, "migrate", cut(gate)))).toEqual(["production-backup-gate"]);
    expect(ruleSet("production.yml", inJob(prod, "migrate", last(gate)))).toEqual(["production-backup-gate"]);
    expect(ruleSet("production.yml", inJob(prod, "migrate", (t) => t.replace(gate, "run: node scripts/prod/backup-gate.mjs --advisory\n")))).toEqual(["production-backup-gate"]);
    const forced = (t: string) => t.replace(step(t, gate), step(t, gate).replace("FIRST_RUN: ${{ inputs.first_run }}", 'FIRST_RUN: "true"'));
    expect(ruleSet("production.yml", inJob(prod, "migrate", forced))).toEqual(["production-backup-gate"]);
  });

  it("reference data needs the plan and 0 pending migrations", () => {
    for (const [name, text, job] of [["production.yml", prod, "reference-data"], ["demo.yml", demo, "reference-data"]] as const) {
      expect(ruleSet(name, inJob(text, job, cut(PENDING))), job).toEqual(["release-schema-current"]);
      expect(ruleSet(name, inJob(text, job, (t) => t.replace("    needs: plan\n", ""))), job).toEqual(["release-schema-current"]);
      expect(ruleSet(name, inJob(text, job, (t) => t.replace("${{ needs.plan.outputs.pending }}", '"0"'))), job).toEqual(["release-schema-current"]);
    }
    const line = /run: '(\[ "\$PENDING" = "0" \][^\n]+)'\n/.exec(prod)![1];
    const ok = (pending: string) => spawnSync("bash", ["-e", "-c", line], { encoding: "utf8", env: { PATH: process.env.PATH, PENDING: pending, NODE_ENV: "test" } }).status;
    expect(["0", "", "1", "216"].map(ok)).toEqual([0, 1, 1, 1]);
  });

  it("the first seed and both demo resets run the release demo is on: the step cannot go, come late, or be undone by another checkout", () => {
    for (const job of ["seed-first-run", "reset", "scheduled-reset"]) {
      expect(ruleSet("demo.yml", inJob(demo, job, cut(RELEASE))), job).toEqual(["demo-release-code"]);
      expect(ruleSet("demo.yml", inJob(demo, job, last(RELEASE))), job).toEqual(["demo-release-code"]);
      expect(ruleSet("demo.yml", inJob(demo, job, (t) => t.replace("run: npm ci --ignore-scripts", "run: git checkout main && npm ci --ignore-scripts"))), job).toEqual(["demo-release-code"]);
      expect(ruleSet("demo.yml", inJob(demo, job, (t) => t.replace("DEMO_ORIGIN: ${{ vars.DEMO_ORIGIN }}", "DEMO_ORIGIN: https://staging.example.test"))), job).toEqual(["demo-release-code"]);
    }
  });

  /** Hardening after PR #111 (its re-review). */
  const PUSH_LINE = 'npx supabase db push --db-url "$DB_URL" --yes';
  const addStep = (run: string) => (t: string) => t.replace("      - name: npm ci (no install scripts", `      - name: extra\n        run: |\n          ${run}\n      - name: npm ci (no install scripts`);

  it("a job that builds demo clinics under another name still needs the release step", () => {
    for (const run of ["npm run seed:demo -- --reset", 'npx tsx scripts/seed-demo "$MODE"', "npm run 'seed:demo'"]) {
      const text = inJob(demo, "reset", (t) => cut(RELEASE)(t).replace(/run: npx tsx scripts\/seed-demo\.ts [^\n]+/, `run: ${run}`));
      expect(ruleSet("demo.yml", text), run).toEqual(["demo-release-code"]);
    }
  });

  it("after the release step, that release's own plan runs on demo's history before the seed", () => {
    const plan = "node scripts/staging/migration-plan.mjs --env demo\n";
    for (const job of ["seed-first-run", "reset", "scheduled-reset"]) {
      expect(ruleSet("demo.yml", inJob(demo, job, cut(plan))), `${job} without`).toEqual(["demo-release-code"]);
      expect(ruleSet("demo.yml", inJob(demo, job, last(plan))), `${job} late`).toEqual(["demo-release-code"]);
      expect(ruleSet("demo.yml", inJob(demo, job, (t) => t.replace(plan, `${plan.trimEnd()} || true\n`))), `${job} ignored`).toEqual(["demo-release-code"]);
      // Before the release is checked out it would read the files of main.
      const early = (t: string) => t.replace(step(t, plan), "").replace(step(t, RELEASE), step(t, plan) + step(t, RELEASE));
      expect(ruleSet("demo.yml", inJob(demo, job, early)), `${job} early`).toEqual(["demo-release-code"]);
    }
  });

  it("the plan is the exact migration-plan.mjs step and its count is never written by hand", () => {
    for (const [name, text, env] of [["production.yml", prod, "production"], ["demo.yml", demo, "demo"]] as const) {
      const run = `            node scripts/staging/migration-plan.mjs --env ${env}\n`;
      const edits: [string, (t: string) => string][] = [
        ["an ignored failure", (t) => t.replace(run, run.replace("\n", " || true\n"))],
        ["always a first run", (t) => t.replace('if [ "$FIRST_RUN" = "true" ]', "if true")],
        ["a fixed first_run", (t) => t.replace("FIRST_RUN: ${{ inputs.first_run }}", 'FIRST_RUN: "true"')],
        ["another plan", (t) => t.replace(run, run.replace(`--env ${env}`, "--env staging"))],
        ["an echoed count", (t) => t.replace(run, '            echo "pending=0" >> "$GITHUB_OUTPUT"\n')],
        ["an extra step that writes the count", (t) => t.replace("      - name: Pending migrations", '      - name: x\n        run: echo "pending=0" >> "$GITHUB_OUTPUT"\n      - name: Pending migrations')],
        ["a replaced node", (t) => t.replace("      - name: Pending migrations", '      - name: x\n        run: echo "$PWD/fake" >> "$GITHUB_PATH"\n      - name: Pending migrations')],
        ["continue-on-error on the step", (t) => t.replace("        id: plan\n", "        id: plan\n        continue-on-error: true\n")],
        ["a fixed output", (t) => t.replace("pending: ${{ steps.plan.outputs.pending }}", 'pending: "0"')],
        ["another step's output", (t) => t.replace("steps.plan.outputs", "steps.other.outputs")],
        ["an output with a fallback", (t) => t.replace("outputs.pending }}", "outputs.pending || '0' }}")],
      ];
      for (const [label, edit] of edits) expect(ruleSet(name, inJob(text, "plan", edit)), `${name}: ${label}`).toEqual(["release-plan-step"]);
    }
    expect(ruleSet("staging.yml", inJob(staging, "plan", (t) => t.replace("run: node scripts/staging/migration-plan.mjs", "run: node scripts/staging/migration-plan.mjs || true")))).toEqual(["release-plan-step"]);
  });

  it("a first run is refused on a database that is not empty: the check stands before the migration", () => {
    for (const [name, text, env] of [["production.yml", prod, "production"], ["demo.yml", demo, "demo"]] as const) {
      const expectEmpty = `migration-plan.mjs --env ${env} --expect-empty`;
      for (const edit of [cut(expectEmpty), last(expectEmpty), (t: string) => t.replace(`${expectEmpty} --var`, `${expectEmpty} || true; echo --var`)]) {
        expect(ruleSet(name, inJob(text, "migrate", edit)), name).toEqual(["first-run-empty-database"]);
      }
    }
  });

  it("each environment has one literal queue, and no job a second one", () => {
    for (const [name, text, group] of [["production.yml", prod, "  group: production\n"], ["demo.yml", demo, "  group: demo\n"], ["staging.yml", staging, /  group: \$\{\{ .*\n/]] as const) {
      for (const other of ["  group: other\n", "  group: ${{ github.run_id }}\n", "  group: staging\n"]) {
        const edited = text.replace(group, other);
        expect(edited).not.toBe(text);
        expect(ruleSet(name, edited), `${name} ${other}`).toEqual(["environment-concurrency"]);
      }
      const own = inJob(text, "migrate", (t) => t.replace("    runs-on:", "    concurrency:\n      group: x\n      cancel-in-progress: false\n    runs-on:"));
      expect(ruleSet(name, own), `${name} job level`).toEqual(["environment-concurrency"]);
    }
    // The same Environment used from another file waits in the same queue.
    expect(rules(".github/workflows/hotfix.yml", prod.replace("  group: production\n", "  group: hotfix\n"))).toContain("environment-concurrency");
  });

  it("every way to apply migrations counts as one, and only the target guard's exact step is accepted", () => {
    const forms = [
      "npx supabase migration up --db-url x",
      "npx supabase migration --workdir . up",
      "npx supabase db --workdir . push --yes",
      "npx supabase db --debug push",
      'npx supabase "db" --profile=x \\\n            push',
    ];
    for (const run of forms) {
      // In a job without the plan, both rules; in ci.yml too.
      expect(ruleSet("staging.yml", inJob(staging, "seed", addStep(run))), run).toEqual(["migration-command", "staging-plan-before-migrate"]);
      expect(ruleSet("staging.yml", inJob(staging, "migrate", addStep(run))), run).toEqual(["migration-command"]);
      const ci = workflow("ci.yml");
      expect(ruleSet("ci.yml", ci.replace("run: node scripts/ci/assert-no-env-files.mjs", `run: |\n          ${run}`)), run).toContain("migration-command");
    }
    for (const [name, text] of [["production.yml", prod], ["demo.yml", demo], ["staging.yml", staging]] as const) {
      const weak: [string, (t: string) => string][] = [
        ["--include-all", (t) => t.replace(PUSH_LINE, `${PUSH_LINE} --include-all`)],
        ["the raw secret as the URL", (t) => t.replace(PUSH_LINE, PUSH_LINE.replace("$DB_URL", `$${name.split(".")[0].toUpperCase()}_DB_URL`))],
        ["a URL that did not come from the guard", (t) => t.replaceAll(/DB_URL="\$\(node [^\n]+--print-db-url --no-password\)"/g, 'DB_URL="$OTHER"')],
        ["the linked project", (t) => t.replace(PUSH_LINE, "npx supabase db push --linked --yes")],
        ["no TLS", (t) => t.replaceAll("PGSSLMODE: require", "PGSSLMODE: disable")],
      ];
      for (const [label, edit] of weak) expect(ruleSet(name, inJob(text, "migrate", edit)), `${name}: ${label}`).toEqual(["migration-command"]);
    }
    // One command folded over two lines (`run: >-`).
    for (const run of ["npx supabase db\n          push --yes", "npx supabase migration\n          up"]) {
      const folded = (t: string) => t.replace("      - name: npm ci (no install scripts", `      - name: extra\n        run: >-\n          ${run}\n      - name: npm ci (no install scripts`);
      expect(ruleSet("staging.yml", inJob(staging, "migrate", folded)), run).toEqual(["migration-command"]);
      expect(ruleSet("staging.yml", inJob(staging, "seed", folded)), run).toEqual(["migration-command", "staging-plan-before-migrate"]);
    }
    // --include-all alone, in a variable, in any workflow.
    const nightly = workflow("nightly.yml");
    const text = nightly.replace('          body="Nightly run failed', '          FLAGS="--include-all"\n          body="Nightly run failed');
    expect(text).not.toBe(nightly);
    expect(ruleSet("nightly.yml", text)).toEqual(["migration-command"]);
  });

  it("no Environment job wipes a database or rewrites its history; ci.yml still resets its own local stack", () => {
    for (const run of ["npx supabase db reset --db-url x", "npx supabase migration down --last 1", "npx supabase migration --workdir . repair 000001 --status applied", "npx supabase migration squash", "npx supabase db \\\n            reset"]) {
      for (const [name, text, job] of [["production.yml", prod, "migrate"], ["demo.yml", demo, "reset"], ["staging.yml", staging, "seed"], ["backup.yml", workflow("backup.yml"), "backup"]] as const) {
        expect(ruleSet(name, inJob(text, job, addStep(run))), `${name} ${run}`).toEqual(["migration-command"]);
      }
    }
    expect(workflow("ci.yml")).toContain("npx supabase db reset --local");
    expect(ruleSet("ci.yml", workflow("ci.yml"))).toEqual([]);
  });

  it("the scheduled reset keeps the PO's switch", () => {
    for (const [from, to] of [[" && vars.DEMO_RESET_ENABLED == 'true'", ""], ["DEMO_RESET_ENABLED == 'true'", "DEMO_RESET_ENABLED != 'false'"]]) {
      expect(ruleSet("demo.yml", inJob(demo, "scheduled-reset", (t) => t.replace(from, to)))).toEqual(["demo-reset-scope"]);
    }
  });

  it("the paid live eval asks for the typed word before it reads a key", () => {
    const evalYml = workflow("ai-eval.yml");
    const guard = '[ "$CONFIRM" = "live-eval" ]';
    for (const edit of [cut(guard), last(guard), (t: string) => t.replace(`${guard} ||`, `${guard} || true ||`)]) {
      expect(ruleSet("ai-eval.yml", inJob(evalYml, "eval", edit))).toEqual(["release-confirm"]);
    }
    const line = /run: '(\[ "\$CONFIRM" = "live-eval" \][^\n]+)'\n/.exec(evalYml)![1];
    const ok = (confirm: string) => spawnSync("bash", ["-e", "-c", line], { encoding: "utf8", env: { PATH: process.env.PATH, CONFIRM: confirm, NODE_ENV: "test" } }).status;
    expect(["live-eval", "", "Live-Eval", "yes"].map(ok)).toEqual([0, 1, 1, 1]);
  });

  it("`actions: write` is refused everywhere, at the top or in a job", () => {
    const ci = workflow("ci.yml");
    expect(ruleSet("ci.yml", ci.replace("permissions:\n  contents: read\n", "permissions:\n  contents: read\n  actions: write\n"))).toEqual(["managed-runner-scope", "no-actions-write"]);
    const nightly = workflow("nightly.yml");
    const text = nightly.replace(/ {6}actions: read [^\n]*\n {6}issues: write\n/, "      issues: write\n      actions: write\n");
    expect(text).not.toBe(nightly);
    expect(ruleSet("nightly.yml", text)).toEqual(["no-actions-write"]);
    const quoted = nightly.replace(/ {6}actions: read [^\n]*\n {6}issues: write\n/, '      issues: write\n      "actions": "write"\n');
    expect(ruleSet("nightly.yml", quoted)).toEqual(["no-actions-write"]);
  });

  it("an Environment job has no status function in its if: and no continue-on-error", () => {
    for (const [name, text, job] of [["production.yml", prod, "migrate"], ["demo.yml", demo, "reference-data"], ["staging.yml", staging, "migrate"]] as const) {
      for (const fn of ["always()", "!cancelled()", "failure ()", "Success()"]) {
        expect(ruleSet(name, inJob(text, job, (t) => t.replace(/(\n {4}if: \$\{\{ [^\n]*?) \}\}\n/, `$1 && ${fn} }}\n`))), `${job} ${fn}`).toEqual(["environment-job-if"]);
      }
      expect(ruleSet(name, inJob(text, job, (t) => t.replace("    runs-on:", "    continue-on-error: true\n    runs-on:")))).toEqual(["environment-job-if"]);
    }
  });

  it("any job that runs `db push` needs the plan, whatever the job or the file is called", () => {
    const renamed = staging.replace("\n  migrate:\n    name: migrate\n    needs: plan\n", "\n  apply:\n    name: apply\n");
    expect(renamed).not.toBe(staging);
    for (const name of ["staging.yml", "hotfix.yml"]) {
      const found = checkWorkflow(`.github/workflows/${name}`, renamed);
      expect(found.map((f) => f.rule), name).toEqual(["staging-plan-before-migrate"]);
      expect(found[0].message).toContain("job `apply` must declare `needs: plan`");
    }
    // Written across lines or with quotes, in a job that has another name and duty.
    for (const run of ["npx supabase db \\\n            push --db-url x", 'npx supabase "db" "push"']) {
      const hidden = inJob(staging, "seed", (t) => t.replace("run: npm ci --ignore-scripts\n", `run: |\n            npm ci --ignore-scripts\n            ${run}\n`));
      expect(ruleSet("staging.yml", hidden), run).toEqual(["migration-command", "staging-plan-before-migrate"]);
    }
  });

  it("the staging plan needs the default-branch condition too", () => {
    const text = inJob(staging, "plan", (t) => t.replace(" && github.ref_name == github.event.repository.default_branch", ""));
    expect(ruleSet("staging.yml", text)).toEqual(["staging-active-branch"]);
  });

  it("an Environment workflow queues: a concurrency group, never cancelled, and every waiting run kept when it migrates", () => {
    for (const name of ["staging.yml", "production.yml", "demo.yml", "drift.yml", "backup.yml", "ops-report.yml", "ai-eval.yml"]) {
      const text = workflow(name);
      const without = text.replace(/\nconcurrency:\n(?: {2}.*\n)+/, "\n");
      expect(without, name).not.toBe(text);
      expect(ruleSet(name, without), name).toEqual(["environment-concurrency"]);
      expect(ruleSet(name, text.replace("  cancel-in-progress: false\n", "  cancel-in-progress: true\n")), name).toEqual(["environment-concurrency"]);
      expect(ruleSet(name, text.replace("  cancel-in-progress: false\n", "")), name).toEqual(["environment-concurrency"]);
    }
    for (const [name, text] of [["staging.yml", staging], ["production.yml", prod], ["demo.yml", demo]]) {
      expect(ruleSet(name, text.replace("  queue: max\n", "")), name).toEqual(["environment-concurrency"]);
    }
    const own = inJob(prod, "migrate", (t) => t.replace("    runs-on:", "    concurrency:\n      group: x\n      cancel-in-progress: true\n    runs-on:"));
    expect(ruleSet("production.yml", own)).toEqual(["environment-concurrency"]);
  });

  it("task plan is the default and writes nothing: with it only the read-only plan job runs", () => {
    for (const [text, jobs] of [[prod, ["migrate", "reference-data"]], [demo, ["migrate", "seed-first-run", "reset", "reference-data", "scheduled-reset"]]] as const) {
      expect(text).toMatch(/\n {6}task:\n(?: {8}.*\n)*? {8}options: \[plan, [^\]]+\]\n {8}default: plan\n/);
      const jobIf = (job: string) => new RegExp(`\\n {2}${job}:\\n(?: {4}[^\\n]*\\n)*? {4}if: ([^\\n]+)\\n`).exec(text)![1];
      const runs = (job: string, task: string) => evaluateIf(jobIf(job), { github: { ref: "refs/heads/main", event_name: "workflow_dispatch" }, inputs: { task }, vars: { DEMO_RESET_ENABLED: "true" } });
      expect(jobs.filter((job) => runs(job, "plan"))).toEqual([]);
      for (const task of ["plan", ...jobs.filter((j) => j !== "scheduled-reset")]) {
        expect(runs("plan", task), task).toBe(true);
        expect(jobs.filter((job) => runs(job, task))).toEqual(task === "plan" ? [] : [task]);
      }
    }
  });
});

describe("ci.yml: an edited pull request (PR #111 review)", () => {
  const ci = workflow("ci.yml");
  it("a changed base starts a run, and no required check can be skipped by a cancelled one", () => {
    expect(ci).toMatch(/\n {4}types: \[[^\]]*\bedited\b[^\]]*\]\n/);
    // GitHub counts a skipped required check as passed. A job without `if:` and `needs:` is never skipped; a gate must be always().
    for (const job of ["static", "security", "test", "build", "e2e"]) {
      const text = new RegExp(`\\n {2}${job}:\\n(?: {4}.*\\n)*`).exec(ci)![0];
      const condition = /\n {4}if: (.*)\n/.exec(text)?.[1];
      const needs = /\n {4}needs: (.*)\n/.exec(text)?.[1];
      if (needs === undefined) expect(condition, job).toBeUndefined();
      else {
        expect(condition, job).toBe("${{ always() }}");
        expect(needs, job).toContain("changes");
        expect(text, job).toContain(`run: node scripts/ci/needs-gate.mjs --gate ${job} `);
      }
    }
  });
});

describe("workflow policy: a third-party managed runner never sees a credential (2026-12-25)", () => {
  const MANAGED = "runs-on: ${{ vars.HEAVY_RUNNER || 'ubuntu-24.04' }}";
  const found = (name: string, edit: (t: string) => string) => {
    const text = workflow(name);
    const edited = edit(text);
    expect(edited).not.toBe(text);
    return [...new Set(rules(`.github/workflows/${name}`, edited))];
  };

  it("ci.yml uses it and passes", () => {
    expect(workflow("ci.yml")).toContain(MANAGED);
    expect(rules(".github/workflows/ci.yml", workflow("ci.yml"))).toEqual([]);
  });

  it("a staging, production, demo or drift job moved to it is refused", () => {
    for (const name of ["staging.yml", "production.yml", "demo.yml", "drift.yml"]) {
      expect(found(name, (t) => t.replaceAll("runs-on: ubuntu-24.04", MANAGED)), name).toContain("managed-runner-scope");
    }
  });

  it("a secret in the job or at the workflow level, or a write permission, is refused", () => {
    const secret = "${{ secrets.ANY_KEY }}";
    expect(found("ci.yml", (t) => t.replace(MANAGED, `${MANAGED}\n    env:\n      K: ${secret}`))).toEqual(["managed-runner-scope"]);
    expect(found("ci.yml", (t) => t.replace(/^env:\n/m, `env:\n  K: ${secret}\n`))).toEqual(["managed-runner-scope"]);
    expect(found("ci.yml", (t) => t.replace(MANAGED, `${MANAGED}\n    permissions:\n      contents: write`))).toContain("managed-runner-scope");
  });

  it("any other label, literal or computed, is refused", () => {
    for (const label of ["avrea-ubuntu-24.04-4-vcpu", "self-hosted", "${{ vars.OTHER }}", "${{ inputs.runner || 'ubuntu-24.04' }}"]) {
      expect(found("ci.yml", (t) => t.replace(MANAGED, `runs-on: ${label}`)), label).toContain("managed-runner-scope");
    }
  });
});
