#!/usr/bin/env node
/**
 * GitHub Actions workflow policy (V2-03 03-08, hardened in 03-13b M-POLICY; rulings R-9, R-19, R-21; threat T-03-09).
 * Runs in the `static` job over `.github/workflows/*.yml`.
 *
 * Rules (each failure names its rule id, the file and the line):
 *   parseable-yaml              the workflow is block-style YAML this checker reads completely (see "Reader" below);
 *                               anything else fails closed instead of being skipped;
 *   uses-pinned                 every `uses:` is pinned to a full 40-hex commit SHA (`owner/repo[/path]@<sha>`), a
 *                               local action (`./…`) or a digest-pinned image (`docker://…@sha256:<64 hex>`);
 *   top-level-permissions       the workflow declares a top-level `permissions:` block (least-privilege token);
 *   no-write-all                no `permissions: write-all`, at the top or in any job;
 *   no-pull-request-target      no workflow triggers on `pull_request_target` (repo rule RL-2);
 *   staging-no-pr-trigger       a staging workflow (file `staging.yml` / `drift.yml`, or any workflow that references a
 *                               staging secret or uses a `staging*` Environment) triggers only on `push`, `schedule` or
 *                               `workflow_dispatch`, in any YAML form (so never `pull_request*`, `workflow_run`,
 *                               `issue_comment`, ...): PR code never runs next to staging credentials (R-19);
 *   staging-read-only-token     a staging workflow grants no `write` scope (top level or job level) and no `write-all`;
 *   staging-secret-needs-environment
 *                               a staging secret (`secrets.<NAME containing STAGING>`) is referenced only inside a job
 *                               that declares `environment:` (PO approval / branch policy, R-9, R-21), never at the
 *                               workflow level;
 *   staging-secret-step-scope   inside a job, a staging secret appears only in a step's `env:` (never job-level `env`,
 *                               `with:`, `if:` or a `run:` script), so it reaches exactly the one step that needs it;
 *   privileged-no-cache         a privileged job (one with an `environment`, or any job of a staging workflow) restores
 *                               no cache: no `actions/cache*` step and no `cache:` input (e.g. setup-node's npm cache);
 *   privileged-ignore-scripts   in a privileged job every `npm ci` / `npm install` / `pnpm install` runs with
 *                               `--ignore-scripts` (no install script runs next to a staging secret);
 *   privileged-checkout-no-persist
 *                               in a privileged job every `actions/checkout` sets `persist-credentials: false`;
 *   run-no-untrusted-expression no `${{ … }}` in a `run:` script that reads attacker-controllable or secret data
 *                               (`github.head_ref`, `github.event.*`, `inputs.*`, `steps.*.outputs.*`, `secrets.*`);
 *                               in a staging workflow no `${{ … }}` at all in `run:` (values reach the shell through
 *                               `env:` only);
 *   managed-runner-scope        (2026-12-25) a job runs on the literal `ubuntu-24.04` or on exactly
 *                               `${{ vars.HEAVY_RUNNER || 'ubuntu-24.04' }}` (a third-party managed runner). A job on the
 *                               managed runner has no `environment:`, is not in a staging workflow, reads no secret (its
 *                               own or the workflow level's) and has no `write` permission;
 *   no-secrets-dump             no `toJSON(secrets)` and no `secrets: inherit`;
 *   staging-plan-before-migrate (V2-04 04-00, review A L-5) in `staging.yml`, the `migrate` job `needs: plan`, and the
 *                               `plan` job exists and runs in Environment `staging-readonly` (no reviewer, read-only
 *                               role), so the PO sees the pending migrations before approving `staging`;
 *   staging-db-url-no-password  (04-00, review A L-7) in a staging workflow, every `run:` command that uses the target
 *                               guard's `--print-db-url` also passes `--no-password`: the CLI gets the password as
 *                               `PGPASSWORD` (`--print-pgpassword`), never in argv;
 *   staging-backup-environment-scope
 *                               (V2-04 04-05a, ruling R-48) the reviewer-free Environment `staging-backup` (backup
 *                               secrets only) may be used only by `backup.yml`: no other workflow gets its secrets
 *                               without the reviewed `staging` Environment;
 *   staging-readonly-secrets-ro (V2-04 04-06, ruling R-28, T-04-15) a job in Environment `staging-readonly` references
 *                               only secrets whose names end in `_RO` (the Environment's read-only credentials), so a
 *                               write credential never reaches the reviewer-free read-only Environment;
 *   staging-branch-only         (04-06; both branches since 2026-12-25) every job in a `staging*` Environment has a
 *                               job-level `if:` that starts with exactly `(github.ref == 'refs/heads/main' || github.ref ==
 *                               'refs/heads/feature/v2')` and adds only `&&` conditions (no top-level `||` that could
 *                               run it from another ref), on top of the Environments' branch rules;
 *   staging-active-branch       (2026-12-25) a job in the reviewed `staging` Environment (migrate, seed, re-check) also
 *                               requires `github.ref_name == github.event.repository.default_branch`: while two branches
 *                               may start it, only the default one changes staging, so no release is migrated twice;
 *   ops-report-read-only        (04-06, R-28) every job of `ops-report.yml` runs in Environment `staging-readonly`
 *                               (the report reads counts with the read-only role; never the reviewed `staging` one).
 *   environment-literal         (V2-04 04-07c, review C M-1) a job's `environment:` (scalar or `name:`) is a literal
 *                               name: no `${{ … }}` (a `vars`/`matrix`/`inputs` value would hide which Environment, and
 *                               so which secrets, the job gets);
 *   environment-known           (04-07c, M-1) the name is exactly one of the repository's Environments, spelled in
 *                               lower case (`staging`, `staging-readonly`, `staging-backup`). GitHub matches
 *                               Environment names case-insensitively, so `Staging-Backup` IS `staging-backup`; every
 *                               rule above compares the lower-cased name, and a variant spelling is refused outright;
 *   no-dynamic-secret           (04-07c, M-1) inside `${{ … }}` the `secrets` context is read only as `secrets.NAME` or
 *                               `secrets['NAME']`: no `secrets[matrix.n]`, `secrets[format(…)]` or any other computed
 *                               index, which no name-based rule can see;
 *   staging-exact-ref-step      (04-07c, review C L-3) GitHub expressions compare strings case-insensitively, so the
 *                               `if:` above also admits a branch `Feature/V2`. The first step of every job in a
 *                               `staging*` Environment is the case-sensitive shell check
 *                               `[ "$GITHUB_REF" = "refs/heads/main" ] || [ "$GITHUB_REF" = "refs/heads/feature/v2" ] ||
 *                               { echo "…" >&2; exit 1; }` with no
 *                               `if:`, `shell:`, `env:` or `continue-on-error:` of its own (it runs before any step that holds
 *                               a secret);
 *   workflow-run-pinned         (04-07c, review C L-2) a workflow triggered by `workflow_run` (which matches the
 *                               triggering workflow by its editable `name:`) has, on every job, an `if:` whose
 *                               top-level `&&` conjuncts include `github.event.workflow_run.path ==
 *                               '.github/workflows/<file>'`, `github.event.workflow_run.head_repository.full_name ==
 *                               github.repository` and `contains(fromJSON('[…]'), github.event.workflow_run.event)`
 *                               listing only `schedule` / `workflow_dispatch`, and no top-level `||`.
 *
 *
 * Environments plan C4 (PO decisions 2026-12-21 and 2026-12-25: every merge into `main` updates staging only; demo and
 * production deploy from main, each started by hand behind a reviewer-gated Environment):
 *   environment branch          every Environment belongs to one branch: `staging`, `staging-readonly`, `staging-backup`,
 *                               `ai-eval` and `demo-reset` to main or feature/v2 (rules `staging-branch-only` and
 *                               `staging-exact-ref-step` above); `production`, `production-readonly`, `demo` and
 *                               `demo-readonly` to main, with the same two checks against `refs/heads/main`
 *                               (`main-only`, `main-exact-ref-step`). So production and demo never run from
 *                               feature/v2;
 *   main-dispatch-only          a job in a main Environment requires `github.event_name == 'workflow_dispatch'` among the
 *                               top-level `&&` conjuncts of its `if:` (started by hand, never by a push or a schedule);
 *   demo-reset-scope            the reviewer-free `demo-reset` Environment is used only by `demo.yml`, only by a job whose
 *                               `if:` requires `github.event_name == 'schedule'`, whose every checkout sets `ref: refs/heads/main`
 *                               (the schedule runs on the default branch; the reset runs main's code against demo's
 *                               main schema), and which holds no write database URL (a `*DB_URL*` secret must end in `_RO`);
 *   checkout-ref                outside `demo-reset`, a job with an Environment never sets `ref:` on a checkout (it runs
 *                               the commit its branch rule admitted, not another one);
 *   environment-family          one workflow uses Environments of one family only (staging, production, demo, ai-eval);
 *                               a job in a production Environment references only `PRODUCTION_*` secrets, a demo job only
 *                               `DEMO_*` secrets, and no other job names a `PRODUCTION` or `DEMO` secret;
 *   environment-job-hardening   (C4 security review) a job with an Environment sets no `defaults:`, `container:` or
 *                               `services:`, no `GITHUB_*`/`RUNNER_*` key in any `env:`, runs no local (`./`) action,
 *                               checks out no other `repository:`, and a step whose `if:` uses always()/failure()/
 *                               cancelled() runs no script and reads no secret (it would run after a failed ref check);
 *                               the workflow sets no top-level `defaults:` when it has Environment jobs. Also since then:
 *                               escapes in double-quoted scalars fail `parseable-yaml`, secret and context names match
 *                               case-insensitively, and an `if:` with more than one `${{` or text around it is read as
 *                               the empty expression (no guard accepts it);
 *   the read-only and plan rules (`staging-readonly-secrets-ro`, `staging-plan-before-migrate`) also cover
 *   `production-readonly` / `production.yml` and `demo-readonly` / `demo.yml`; secrets whose names contain
 *   `PRODUCTION` or `DEMO` follow the staging-secret scope rules.
 *
 * Review of PR #111 (2026-12-25; required reviewers do not exist on a private repository of a GitHub Team organisation, so
 * the workflows carry the gates and this policy requires them by their exact command; see GUARDS):
 *   no-actions-write            no `actions: write`, in any workflow (its token could start the production workflow);
 *   environment-job-if          a job with an Environment has no always()/success()/failure()/cancelled() in its `if:` and
 *                               no job-level `continue-on-error:` (it would run after a failed plan, or hide a failure);
 *   environment-concurrency     a workflow with Environment jobs has a workflow-level `concurrency:` with a `group` and
 *                               `cancel-in-progress: false`, no job of it sets another value, and a workflow that runs
 *                               `db push` also sets `queue: max` (GitHub's default drops a waiting migration when another
 *                               run arrives);
 *   staging-plan-before-migrate also covers every job of every workflow whose script runs `db push`, whatever its name;
 *   staging-active-branch       also covers the `plan` job of staging;
 *   release-confirm             every job in Environment `production` or `demo` compares the typed `confirm` input with
 *                               GITHUB_SHA, and a job that runs `seed-staging.ts --reset` asks for `seed-reset`;
 *   release-green-run           every job in Environment `production` or `demo` runs scripts/release/green-run.mjs;
 *   release-schema-current      a job that runs `reference-data.ts` needs the plan and stops unless it listed 0 pending
 *                               migrations;
 *   production-backup-gate      a production job that migrates runs scripts/prod/backup-gate.mjs (enforcing) first;
 *   demo-release-code           every job that runs `seed-demo` (or `npm run seed:demo`) first checks out the release demo is running
 *                               (scripts/demo/use-release.mjs: on main, schema current), with no checkout after it, and then that
 *                               release's migration-plan.mjs, so a database newer than the release is refused.
 *   Hardening after PR #111:
 *   release-plan-step           the `plan` job runs the exact migration-plan.mjs step, its only output is that step's
 *                               `pending`, and none of its scripts writes an output, variable or path;
 *   first-run-empty-database    a production or demo job that migrates first runs the exact `--expect-empty` step;
 *   migration-command           `db push` (flags between the words or not) and `migration up` count as migrations; each
 *                               must be the exact step that takes its URL from the target guard's `--print-db-url`;
 *                               `--include-all` is refused in every workflow, and `db reset`, `migration down`, `migration
 *                               repair` and `migration squash` in every Environment job;
 *   environment-concurrency     the group is the literal `production` or `demo`, or staging's default-branch form, and no
 *                               job of those workflows has a `concurrency:` of its own;
 *   release-confirm             also covers the paid live eval (Environment `ai-eval`, word `live-eval`);
 *   demo-reset-scope            the scheduled reset keeps its `vars.DEMO_RESET_ENABLED == 'true'` condition.
 *   Each guard is its own step with exactly the listed `run:` and `env:` and nothing else, before the job's first secret
 *   (the backup gate, which needs the database URL, before the first `db push`).
 *
 * Every job with an `environment:` makes its workflow a staging workflow (04-07c, M-1), so the trigger, token and
 * secret-scope rules apply to it whatever its secrets are called; that also refuses `workflow_run` next to any
 * Environment.
 *
 * Reader (no YAML dependency, deliberately small and fail-closed): block mappings and sequences, plain, single- and
 * double-quoted one-line scalars, `|`/`>` block scalars, `[a, b]` flow sequences of plain scalars and the empty `{}`.
 * Refused with `parseable-yaml`: non-empty flow mappings (`on: { pull_request: … }`), nested flow collections,
 * anchors, aliases, merge keys, tags, multi-document streams, directives, tabs in indentation, duplicate keys and
 * keys that are not plain words. A workflow written in a style the reader refuses is rewritten in the repo style,
 * never allowlisted. `uses:`, staging-secret and secrets-dump scans also run over every line (block scalars
 * included, YAML comments excluded), so a `uses:` look-alike inside a script fails closed.
 *
 * Usage: node scripts/ci/workflow-policy.mjs [<file.yml> ...]   (default: .github/workflows/*.yml|yaml)
 * Exit 0 = pass, 1 = a rule failed, 2 = usage / unreadable file.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STAGING_FILES = new Set(["staging.yml", "staging.yaml", "drift.yml", "drift.yaml"]);
/** The only triggers a staging workflow may have (R-19): never anything a PR, a comment or another run can start. */
const STAGING_TRIGGERS = new Set(["push", "schedule", "workflow_dispatch"]);
/** 04-05a (R-48): the reviewer-free Environment for the scheduled backup and the only workflow file allowed to use it. */
const BACKUP_ENVIRONMENT = "staging-backup";
const BACKUP_FILES = new Set(["backup.yml"]);
const GITHUB_RUNNER = "ubuntu-24.04";
const MANAGED_RUNNER = "${{ vars.HEAVY_RUNNER || 'ubuntu-24.04' }}";
const PINNED_ACTION = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/;
const PINNED_DOCKER = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;
// C4: production and demo secrets follow the same scope rules as staging ones.
const STAGING_SECRET =
  /secrets\.([A-Za-z0-9_]*(?:STAGING|PRODUCTION|DEMO)[A-Za-z0-9_]*)|secrets\[\s*['"]([A-Za-z0-9_]*(?:STAGING|PRODUCTION|DEMO)[A-Za-z0-9_]*)['"]\s*\]/gi;
/** Contexts an attacker can influence, or secrets, that must never be interpolated into a shell script. */
// C4 review (M3): expression names are case-insensitive in GitHub (`Secrets.X`, `GITHUB.EVENT`), so every scan is too.
const UNTRUSTED_IN_RUN = /\bgithub\.head_ref\b|\bgithub\.event\b|\bgithub\.event\.|\binputs\.|\bsteps\.[^.\s]+\.outputs\b|\bsecrets\b|\bgithub\.token\b/i;
const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;
const INSTALL_COMMAND = /\b(npm\s+(?:ci|install|i|add)|pnpm\s+(?:install|i|add)|yarn\s+install)\b/;
/** 04-00 (L-5): the staging deploy workflow whose `migrate` job must wait for the read-only `plan` job. */
// C4: production.yml and demo.yml follow the same rule with their own read-only Environment.
const PLAN_ENVIRONMENTS = new Map([
  ["staging.yml", "staging-readonly"],
  ["staging.yaml", "staging-readonly"],
  ["production.yml", "production-readonly"],
  ["production.yaml", "production-readonly"],
  ["demo.yml", "demo-readonly"],
  ["demo.yaml", "demo-readonly"],
]);
const PLAN_JOB = "plan";
const MIGRATE_JOB = "migrate";
/** 04-06 (R-28): jobs in the read-only Environment read only read-only credentials (`*_RO`). */
const READONLY_ENVIRONMENT = "staging-readonly";
/** C4: every reviewer-free read-only Environment. */
const READONLY_ENVIRONMENTS = new Set(["staging-readonly", "production-readonly", "demo-readonly"]);
const READONLY_SECRET_NAME = /_RO$/;
const ANY_SECRET = /secrets\.([A-Za-z0-9_]+)|secrets\[\s*['"]([A-Za-z0-9_]+)['"]\s*\]/gi;
/** 04-06: the ops report workflow runs only in the read-only Environment. */
const READONLY_ONLY_FILES = new Set(["ops-report.yml", "ops-report.yaml"]);
/**
 * 04-06 + PO 2026-12-25: a staging job's `if:` must start with exactly this conjunct: main or feature/v2, in this order.
 * Once feature/v2 is deleted, staging jobs use MAIN_GUARD and MAIN_EXACT_REF_STEP instead.
 */
const STAGING_REF_CONDITION = "(github.ref == 'refs/heads/main' || github.ref == 'refs/heads/feature/v2')";
const STAGING_GUARD = /^\(github\.ref == 'refs\/heads\/main' \|\| github\.ref == 'refs\/heads\/feature\/v2'\)\s*(?:&&([\s\S]*))?$/;
/** PO 2026-12-25: with two staging branches, only the default branch may use the reviewed `staging` Environment. */
const STAGING_ENVIRONMENT = "staging";
const ACTIVE_BRANCH_CONJUNCT = /^github\.ref_name == github\.event\.repository\.default_branch$/;
/** 04-07c (M-1): the repository's GitHub Environments, the only names a job may use (lower case, literal). */
// V2-12B 12B-04: `ai-eval` holds the PO's budget-capped eval key (ai-eval.yml only; PO action 12B-P3 creates it with the PO as reviewer).
// C4 (environments plan, PO decision 2026-12-21): production and demo deploy from main; `demo-reset` (no reviewer) runs
// the scheduled daily demo reset, which runs on the default branch and checks out main.
const KNOWN_ENVIRONMENTS = new Set([
  "staging",
  "staging-readonly",
  "staging-backup",
  "ai-eval",
  "production",
  "production-readonly",
  "demo",
  "demo-readonly",
  "demo-reset",
]);
/** C4: the Environments whose jobs run from main only; every other Environment runs from main or feature/v2. */
const MAIN_ENVIRONMENTS = new Set(["production", "production-readonly", "demo", "demo-readonly"]);
/** C4: the family of each Environment (one family per workflow; secret names per family). */
const ENVIRONMENT_FAMILY = new Map([
  ["staging", "staging"],
  ["staging-readonly", "staging"],
  ["staging-backup", "staging"],
  ["ai-eval", "ai-eval"],
  ["production", "production"],
  ["production-readonly", "production"],
  ["demo", "demo"],
  ["demo-readonly", "demo"],
  ["demo-reset", "demo"],
]);
const DEMO_RESET_ENVIRONMENT = "demo-reset";
const DEMO_RESET_FILES = new Set(["demo.yml", "demo.yaml"]);
const MAIN_GUARD = /^github\.ref\s*==\s*'refs\/heads\/main'\s*(?:&&([\s\S]*))?$/;
const MAIN_EXACT_REF_STEP = /^\[ "\$GITHUB_REF" = "refs\/heads\/main" \] \|\| \{ echo "[^"`$\\]*" >&2; exit 1; \}$/;
const DISPATCH_CONJUNCT = /^github\.event_name\s*==\s*'workflow_dispatch'$/;
const SCHEDULE_CONJUNCT = /^github\.event_name\s*==\s*'schedule'$/;
/** 04-07c (M-1): `secrets` read by a literal name only. */
const LITERAL_SECRET_AT = /^secrets(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\s*'[A-Za-z_][A-Za-z0-9_]*'\s*\]|\[\s*"[A-Za-z_][A-Za-z0-9_]*"\s*\])/i;
/** 04-07c (L-3): the case-sensitive ref check every staging job runs first. */
const STAGING_EXACT_REF_STEP = /^\[ "\$GITHUB_REF" = "refs\/heads\/main" \] \|\| \[ "\$GITHUB_REF" = "refs\/heads\/feature\/v2" \] \|\| \{ echo "[^"`$\\]*" >&2; exit 1; \}$/;
/** 04-07c (L-2): the conjuncts a `workflow_run` job's `if:` must hold. */
const WORKFLOW_RUN_CONJUNCTS = [
  { label: "github.event.workflow_run.path == '.github/workflows/<file>'", re: /^github\.event\.workflow_run\.path\s*==\s*'\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml'$/ },
  { label: "github.event.workflow_run.head_repository.full_name == github.repository", re: /^github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository$/ },
  {
    label: "contains(fromJSON('[\"schedule\",\"workflow_dispatch\"]'), github.event.workflow_run.event)",
    re: /^contains\(\s*fromJSON\(\s*'\[\s*"(?:schedule|workflow_dispatch)"(?:\s*,\s*"(?:schedule|workflow_dispatch)")?\s*\]'\s*\)\s*,\s*github\.event\.workflow_run\.event\s*\)$/,
  },
];

/** True when `expr` has a `||` outside parentheses and quotes (it could hold without the leading conjunct). */
export function hasTopLevelOr(expr) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && expr[i + 1] === "|" && depth <= 0) return true;
  }
  return false;
}

/** The top-level `&&` conjuncts of an expression (outside parentheses and quotes), trimmed. */
export function topLevelConjuncts(expr) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "&" && expr[i + 1] === "&" && depth <= 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

/**
 * PR #111 review: the gate steps, by exact command and exact step `env:`. Nothing else may be set on such a step but its
 * name, so no `if:`, `shell:`, `continue-on-error:` or replaced variable can switch it off.
 */
const REF_ENV = (family) => Object.fromEntries(["PRODUCTION", "STAGING", "DEMO"].map((n) => [`SUPABASE_PROJECT_REF_${n}`, `\${{ vars.SUPABASE_PROJECT_REF_${n} }}`]).concat(family));
const GUARDS = {
  confirm: {
    rule: "release-confirm",
    run: /^\[ "\$CONFIRM" = "\$GITHUB_SHA" \] \|\| \{ echo "[^"`$\\]*" >&2; exit 1; \}$/,
    shown: '[ "$CONFIRM" = "$GITHUB_SHA" ] || { echo "…" >&2; exit 1; }',
    env: { CONFIRM: "${{ inputs.confirm }}" },
  },
  confirmStagingReset: {
    rule: "release-confirm",
    run: /^\[ "\$TASK" = "seed" \] \|\| \[ "\$CONFIRM" = "seed-reset" \] \|\| \{ echo "[^"`$\\]*" >&2; exit 1; \}$/,
    shown: '[ "$TASK" = "seed" ] || [ "$CONFIRM" = "seed-reset" ] || { echo "…" >&2; exit 1; }',
    env: { TASK: "${{ inputs.task }}", CONFIRM: "${{ inputs.confirm }}" },
  },
  greenRun: {
    rule: "release-green-run",
    run: /^node scripts\/release\/green-run\.mjs$/,
    shown: "node scripts/release/green-run.mjs",
    env: { GH_TOKEN: "${{ github.token }}" },
  },
  schemaCurrent: {
    rule: "release-schema-current",
    run: /^\[ "\$PENDING" = "0" \] \|\| \{ echo "[^"`$\\]*" >&2; exit 1; \}$/,
    shown: '[ "$PENDING" = "0" ] || { echo "…" >&2; exit 1; }',
    env: { PENDING: "${{ needs.plan.outputs.pending }}" },
  },
  backupGate: {
    rule: "production-backup-gate",
    run: /^node scripts\/prod\/backup-gate\.mjs$/,
    shown: "node scripts/prod/backup-gate.mjs",
    env: REF_ENV([["PRODUCTION_DB_URL", "${{ secrets.PRODUCTION_DB_URL }}"], ["FIRST_RUN", "${{ inputs.first_run }}"]]),
  },
  demoRelease: {
    rule: "demo-release-code",
    run: /^node scripts\/demo\/use-release\.mjs$/,
    shown: "node scripts/demo/use-release.mjs",
    env: { DEMO_ORIGIN: "${{ vars.DEMO_ORIGIN }}" },
  },
};
const STATUS_FUNCTION = /\b(always|success|failure|cancelled)\s*\(/i;
/** Hardening after PR #111: the plan, migration and first-run steps, by exact text for each environment. */
const FAMILY_ENV = { staging: "", production: "--env production ", demo: "--env demo " };
const urlVar = (family) => `${family.toUpperCase()}_DB_URL`;
const refEnv = (family, extra = []) => ({
  ...Object.fromEntries(["PRODUCTION", "STAGING", "DEMO"].map((n) => [`SUPABASE_PROJECT_REF_${n}`, `\${{ vars.SUPABASE_PROJECT_REF_${n} }}`])),
  ...Object.fromEntries(extra),
});
const roUrl = (family) => [`${urlVar(family)}_RO`, `\${{ secrets.${urlVar(family)}_RO }}`];
const ownerUrl = (family) => [urlVar(family), `\${{ secrets.${urlVar(family)} }}`];
const FIRST_RUN_INPUT = ["FIRST_RUN", "${{ inputs.first_run }}"];
/** A step's script must equal `text`; the reader drops each line's indentation, so it is dropped here too. */
const exactText = (text) => ({ test: (run) => run === text.replace(/^ +/gm, "") });
const maskLine = (family) => `node scripts/staging/target-guard.mjs --env ${family} --var ${urlVar(family)}_RO --mask`;
/** The one step whose `pending` output the write jobs trust. */
const planGuard = (family) => {
  const text =
    family === "staging"
      ? "node scripts/staging/migration-plan.mjs"
      : [
          'if [ "$FIRST_RUN" = "true" ]; then',
          `  node scripts/staging/migration-plan.mjs --env ${family} --first-run`,
          "else",
          `  ${maskLine(family)}`,
          `  node scripts/staging/migration-plan.mjs --env ${family}`,
          "fi",
        ].join("\n");
  return { run: exactText(text), env: refEnv(family, family === "staging" ? [roUrl(family)] : [roUrl(family), FIRST_RUN_INPUT]), keys: family === "staging" ? {} : { id: "plan" } };
};
const firstRunGuard = (family) => ({
  rule: "first-run-empty-database",
  run: exactText(
    [
      'if [ "$FIRST_RUN" = "true" ]; then',
      `  node scripts/staging/migration-plan.mjs --env ${family} --expect-empty --var ${urlVar(family)}`,
      "else",
      '  echo "not a first run: the plan job read the history with the read-only role"',
      "fi",
    ].join("\n"),
  ),
  shown: `migration-plan.mjs --env ${family} --expect-empty (when first_run is ticked)`,
  env: refEnv(family, [ownerUrl(family), FIRST_RUN_INPUT]),
});
const migrationText = (family, last) =>
  [
    `DB_URL="$(node scripts/staging/target-guard.mjs ${FAMILY_ENV[family]}--var ${urlVar(family)} --print-db-url --no-password)"`,
    `PGPASSWORD="$(node scripts/staging/target-guard.mjs ${FAMILY_ENV[family]}--var ${urlVar(family)} --print-pgpassword)"`,
    "export PGPASSWORD",
    `npx supabase db push --db-url "$DB_URL" ${last}`,
  ].join("\n");
const migrationGuard = (family) => {
  const texts = ["--dry-run", "--yes"].map((last) => migrationText(family, last));
  return { run: { test: (run) => texts.includes(run) }, env: refEnv(family, [ownerUrl(family), ["PGSSLMODE", "require"]]) };
};
/** After use-release.mjs: the release's own migration files against demo's history. */
const DEMO_RELEASE_PLAN = {
  rule: "demo-release-code",
  run: exactText(`${maskLine("demo")}\nnode scripts/staging/migration-plan.mjs --env demo`),
  env: refEnv("demo", [roUrl("demo")]),
};
const AI_EVAL_CONFIRM = {
  rule: "release-confirm",
  run: /^\[ "\$CONFIRM" = "live-eval" \] \|\| \{ echo "[^"`$\\]*" >&2; exit 1; \}$/,
  shown: '[ "$CONFIRM" = "live-eval" ] || { echo "…" >&2; exit 1; }',
  env: { CONFIRM: "${{ inputs.confirm }}" },
};
/** The one queue each environment's changes wait in: two workflows with other groups could change it at once. */
const STAGING_GROUP = "${{ github.ref_name == github.event.repository.default_branch && 'staging' || format('staging-inactive-{0}', github.ref_name) }}";
const PENDING_OUTPUT = "${{ steps.plan.outputs.pending }}";
/** Flags (with or without a value) between two words of a CLI command. */
const FLAGS = String.raw`(?:\s+-[^\s]*(?:\s+[^\s-][^\s]*)?)*`;
const MIGRATES = new RegExp(String.raw`\bdb${FLAGS}\s+push\b|\bmigrations?${FLAGS}\s+up\b`);
/** A script with line continuations joined and quotes and backslashes removed, as the shell would split it into words. */
const plainWords = (script) => script.replace(/\\\r?\n/g, " ").replace(/["'\\]/g, "");
/** True when a script applies migrations with the Supabase CLI: `db push` or `migration up`, flags between the words or not. */
// The whole script, not line by line: a folded `run: >-` block is one command written over several lines.
const migrates = (script) => MIGRATES.test(plainWords(script));
/** CLI commands that wipe a database or rewrite its migration history; never next to an Environment's credentials. */
const REWRITES = new RegExp(String.raw`\bdb${FLAGS}\s+reset\b|\bmigrations?${FLAGS}\s+(?:down|repair|squash)\b`);

/** The expression inside an `if:` value (a `${{ … }}` wrapper removed). */
// C4 review (L1): an `if:` with more than one `${{`, or text around a wrapper, renders as a (truthy) string; it is read as
// the empty expression, which no guard accepts (fail closed).
const unwrapExpression = (condition) => {
  const expr = condition.trim();
  const opens = (expr.match(/\$\{\{/g) ?? []).length;
  if (opens > 1) return "";
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(expr);
  if (wrapped) return wrapped[1].includes("}}") ? "" : wrapped[1].trim();
  return opens === 0 ? expr : "";
};

/** Problems with a `workflow_run` job's `if:` (04-07c, L-2), or an empty list. */
export function workflowRunGuardProblems(condition) {
  if (condition === undefined || condition.trim() === "") return ["has no job-level `if:`"];
  const expr = unwrapExpression(condition);
  if (hasTopLevelOr(expr)) return ["has a top-level `||` in its `if:` (a spoofed run could satisfy it)"];
  const conjuncts = topLevelConjuncts(expr);
  return WORKFLOW_RUN_CONJUNCTS.filter((c) => !conjuncts.some((x) => c.re.test(x))).map((c) => `does not require \`${c.label}\` in its \`if:\``);
}

/** Line indices (0-based) of `secrets` reads inside `${{ … }}` that are not `secrets.NAME` / `secrets['NAME']`. */
export function dynamicSecretLines(text) {
  const lines = [];
  for (const m of text.matchAll(EXPRESSION)) {
    const body = m[1];
    const offset = m.index + 3;
    for (const s of body.matchAll(/\bsecrets\b/gi)) {
      if (s.index > 0 && /[.\w-]/.test(body[s.index - 1])) continue; // e.g. `inputs.secrets`, `my-secrets`
      if (LITERAL_SECRET_AT.test(body.slice(s.index))) continue;
      if (/toJSON\(\s*$/i.test(body.slice(0, s.index))) continue; // reported by no-secrets-dump
      lines.push(text.slice(0, offset + s.index).split("\n").length - 1);
    }
  }
  return lines;
}

/** C4: problems with a main-Environment job's `if:` (undefined = none): it must limit the job to main. */
export function mainGuardProblem(condition) {
  if (condition === undefined || condition.trim() === "") return "has no job-level `if:`";
  const m = MAIN_GUARD.exec(unwrapExpression(condition));
  if (!m) return "has an `if:` that does not start with `github.ref == 'refs/heads/main'`";
  if (m[1] !== undefined && hasTopLevelOr(m[1])) return "adds a top-level `||` after the main check (it would also run from other refs)";
  return undefined;
}

/** Problems with a staging job's `if:` (undefined = none): it must limit the job to main or feature/v2. */
export function stagingGuardProblem(condition) {
  if (condition === undefined || condition.trim() === "") return "has no job-level `if:`";
  const m = STAGING_GUARD.exec(unwrapExpression(condition));
  if (!m) return `has an \`if:\` that does not start with \`${STAGING_REF_CONDITION}\``;
  if (m[1] !== undefined && hasTopLevelOr(m[1])) return "adds a top-level `||` after the branch check (it would also run from other refs)";
  return undefined;
}

/** The line without its comment (a `#` that starts the line or follows whitespace, outside quotes). */
export function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

const indentOf = (line) => line.length - line.trimStart().length;
const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, "$2");

// ---------------------------------------------------------------------------------------------------------------------
// Reader: block YAML → { kind: "map", entries: [{ key, line, end, value }] } | { kind: "seq", items: [{ line, end,
// value }] } | { kind: "scalar", value } | null. `line`/`end` are 0-based line indices ([line, end)).
// ---------------------------------------------------------------------------------------------------------------------

class YamlStyleError extends Error {
  constructor(line, message) {
    super(message);
    this.line = line;
  }
}

const KEY_LINE = /^("[A-Za-z0-9_.\/ -]*"|'[A-Za-z0-9_.\/ -]*'|[A-Za-z0-9_][A-Za-z0-9_.\/-]*)\s*:(?:\s+(.*))?$/;
const BLOCK_SCALAR_HEADER = /^[|>](?:[+-]?[1-9]?|[1-9][+-])$/;

function readYaml(text) {
  const raw = text.split(/\r?\n/);
  const lines = raw.map(stripComment);
  const blockScalarLines = new Set();
  const blank = (i) => lines[i].trim() === "";
  const nextContent = (i) => {
    while (i < lines.length && blank(i)) i++;
    return i;
  };

  raw.forEach((line, i) => {
    if (/^\s*\t/.test(line) || /^[ ]*\t/.test(line)) throw new YamlStyleError(i, "tab in indentation");
    if (/^(---|\.\.\.)(\s|$)/.test(lines[i]) || /^%/.test(lines[i])) {
      throw new YamlStyleError(i, "document markers and directives are not supported");
    }
  });

  /** A scalar or collection written on the same line as its key / dash. */
  function inlineValue(rest, i) {
    if (/^[&*!]/.test(rest)) throw new YamlStyleError(i, "anchors, aliases and tags are not supported");
    if (/^[%@`]/.test(rest)) throw new YamlStyleError(i, `a plain scalar cannot start with ${rest[0]}`);
    if (rest.startsWith("{")) {
      if (/^\{\s*\}$/.test(rest)) return { kind: "map", entries: [] };
      throw new YamlStyleError(i, "flow mappings ({ … }) are not supported; write the mapping in block style");
    }
    if (rest.startsWith("[")) {
      const m = /^\[([^\[\]{}]*)\]$/.exec(rest);
      if (!m) throw new YamlStyleError(i, "only flow sequences of plain scalars ([a, b]) are supported");
      const items = m[1].split(",").map((s) => s.trim()).filter(Boolean);
      for (const item of items) if (/^[&*!{[]/.test(item)) throw new YamlStyleError(i, "only plain scalars in flow sequences");
      for (const item of items) if (item.startsWith('"') && item.includes("\\")) throw new YamlStyleError(i, "escape sequences in double-quoted scalars are not supported");
      return { kind: "seq", items: items.map((item) => ({ line: i, end: i + 1, value: { kind: "scalar", value: unquote(item) } })) };
    }
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const q = rest[0];
      let j = 1;
      for (; j < rest.length; j++) {
        if (q === '"' && rest[j] === "\\") j++;
        else if (rest[j] === q) {
          if (q === "'" && rest[j + 1] === "'") j++;
          else break;
        }
      }
      if (j >= rest.length || rest.slice(j + 1).trim() !== "") throw new YamlStyleError(i, "a quoted scalar must open and close on one line");
      // C4 review (M2): GitHub decodes escapes (`\x24{{`, `\u0073ecrets`) before it evaluates; the line scans read raw text.
      if (q === '"' && rest.slice(1, j).includes("\\")) throw new YamlStyleError(i, "escape sequences in double-quoted scalars are not supported");
      return { kind: "scalar", value: rest.slice(1, j) };
    }
    return { kind: "scalar", value: rest };
  }

  /** The value after `key:` or `-` on line i (`rest` = the text after the indicator). Returns { value, next }. */
  function value(rest, i, parentIndent, allowCompactSeq) {
    if (rest === "") {
      const j = nextContent(i + 1);
      if (j < lines.length && indentOf(lines[j]) > parentIndent) return parseNode(j, indentOf(lines[j]));
      if (allowCompactSeq && j < lines.length && indentOf(lines[j]) === parentIndent && /^-(\s|$)/.test(lines[j].trimStart())) {
        return parseSeq(j, parentIndent);
      }
      return { value: null, next: i + 1 };
    }
    if (/^[|>]/.test(rest)) {
      if (!BLOCK_SCALAR_HEADER.test(rest)) throw new YamlStyleError(i, "malformed block scalar header");
      let j = i + 1;
      const body = [];
      while (j < raw.length && (raw[j].trim() === "" || indentOf(raw[j]) > parentIndent)) {
        body.push(raw[j]);
        blockScalarLines.add(j);
        j++;
      }
      while (body.length && body.at(-1).trim() === "") body.pop();
      return { value: { kind: "scalar", value: body.map((l) => l.trim()).join("\n"), block: true }, next: i + 1 + body.length };
    }
    const node = inlineValue(rest, i);
    let j = i + 1;
    if (node.kind === "scalar" && !/^['"]/.test(rest)) {
      // Plain multi-line scalar: more-indented lines continue it.
      const parts = [node.value];
      for (let k = nextContent(j); k < lines.length && indentOf(lines[k]) > parentIndent; k = nextContent(k + 1)) {
        parts.push(lines[k].trim());
        j = k + 1;
      }
      node.value = parts.join(" ");
    } else {
      const k = nextContent(j);
      if (k < lines.length && indentOf(lines[k]) > parentIndent) throw new YamlStyleError(k, "unexpected indentation");
    }
    return { value: node, next: j };
  }

  function parseMap(i, indent) {
    const entries = [];
    const seen = new Set();
    for (i = nextContent(i); i < lines.length; i = nextContent(i)) {
      const ind = indentOf(lines[i]);
      if (ind < indent) break;
      if (ind > indent) throw new YamlStyleError(i, "unexpected indentation");
      const text = lines[i].trimStart();
      if (/^-(\s|$)/.test(text)) break;
      const m = KEY_LINE.exec(text);
      if (!m) throw new YamlStyleError(i, "not a plain `key: value` line (complex keys, merge keys and flow keys are not supported)");
      const key = unquote(m[1]);
      if (seen.has(key)) throw new YamlStyleError(i, `duplicate key \`${key}\``);
      seen.add(key);
      const { value: v, next } = value((m[2] ?? "").trim(), i, indent, true);
      entries.push({ key, line: i, end: next, value: v });
      i = next;
    }
    return { value: { kind: "map", entries }, next: i };
  }

  function parseSeq(i, indent) {
    const items = [];
    for (i = nextContent(i); i < lines.length; i = nextContent(i)) {
      const ind = indentOf(lines[i]);
      if (ind < indent) break;
      if (ind > indent) throw new YamlStyleError(i, "unexpected indentation");
      const text = lines[i].trimStart();
      const m = /^-(?:\s+(.*))?$/.exec(text);
      if (!m) break;
      const content = (m[1] ?? "").trim();
      if (content !== "" && KEY_LINE.test(content)) {
        // `- key: value`: a mapping whose first key sits after the dash; re-indent the line and read the mapping.
        const contentIndent = ind + text.indexOf(content);
        lines[i] = " ".repeat(contentIndent) + content;
        const { value: v, next } = parseMap(i, contentIndent);
        items.push({ line: i, end: next, value: v });
        i = next;
      } else {
        const { value: v, next } = value(content, i, ind, false);
        items.push({ line: i, end: next, value: v });
        i = next;
      }
    }
    return { value: { kind: "seq", items }, next: i };
  }

  function parseNode(i, indent) {
    return /^-(\s|$)/.test(lines[i].trimStart()) ? parseSeq(i, indent) : parseMap(i, indent);
  }

  const start = nextContent(0);
  if (start >= lines.length) return { doc: { kind: "map", entries: [] }, blockScalarLines };
  if (indentOf(lines[start]) !== 0) throw new YamlStyleError(start, "the document must start at column 0");
  const { value: doc, next } = parseNode(start, 0);
  const rest = nextContent(next);
  if (rest < lines.length) throw new YamlStyleError(rest, "content the reader could not attach to the document");
  if (!doc || doc.kind !== "map") throw new YamlStyleError(start, "a workflow must be a mapping");
  return { doc, blockScalarLines };
}

const entryOf = (map, ...keys) => (map && map.kind === "map" ? map.entries.find((e) => keys.includes(e.key)) : undefined);
const scalarOf = (node) => (node && node.kind === "scalar" ? node.value : undefined);

/** Every `secrets.<STAGING…>` reference on `text` (one line). */
function stagingSecretsIn(text) {
  return [...text.matchAll(STAGING_SECRET)].map((m) => m[1] ?? m[2]);
}

/** Trigger names: `on: push`, `on: [push, …]`, a sequence or a mapping of triggers. */
function triggersOf(node) {
  if (!node) return [];
  if (node.kind === "scalar") return [node.value];
  if (node.kind === "seq") return node.items.map((it) => scalarOf(it.value) ?? "(non-scalar trigger)");
  return node.entries.map((e) => e.key);
}

/** `permissions:` problems at one level (top or a job). */
function permissionProblems(node, where, staging, line, fail) {
  if (!node) return;
  for (const e of node.kind === "map" ? node.entries : []) {
    if (e.key.toLowerCase() === "actions" && !["read", "none"].includes((scalarOf(e.value) ?? "").toLowerCase())) {
      fail(e.line, "no-actions-write", `${where} grants \`actions: ${scalarOf(e.value)}\`; that token can start any workflow, the production one included`);
    }
  }
  const v = scalarOf(node);
  if (v !== undefined) {
    if (v === "write-all") fail(line, "no-write-all", `${where} grants \`write-all\`; declare only the scopes the job needs`);
    return;
  }
  if (node.kind !== "map" || !staging) return;
  for (const e of node.entries) {
    if (scalarOf(e.value) === "write") {
      fail(e.line, "staging-read-only-token", `${where} grants \`${e.key}: write\` in a staging workflow; staging jobs get a read-only token`);
    }
  }
}

/**
 * Checks one workflow's text. `file` is used for messages and the staging-file rule.
 * @returns {{ file: string, line: number, rule: string, message: string }[]}
 */
export function checkWorkflow(file, text) {
  const base = path.basename(file);
  const raw = text.split(/\r?\n/);
  const stripped = raw.map(stripComment);
  const failures = [];
  const fail = (line, rule, message) => failures.push({ file, line: line + 1, rule, message });

  let parsed = null;
  try {
    parsed = readYaml(text);
  } catch (e) {
    if (!(e instanceof YamlStyleError)) throw e;
    fail(e.line, "parseable-yaml", `${e.message}; this checker reads block-style YAML only (fail closed)`);
  }
  // Line scans: YAML comments excluded, block scalars (scripts) scanned raw, since `${{ }}` in a shell comment still
  // interpolates.
  const scan = raw.map((line, i) => (parsed?.blockScalarLines.has(i) ? line : stripped[i]));

  scan.forEach((line, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*(.+)$/.exec(line);
    if (!m) return;
    const ref = unquote(m[1]);
    if (ref.startsWith("./")) return;
    if (ref.startsWith("docker://") ? !PINNED_DOCKER.test(ref) : !PINNED_ACTION.test(ref)) {
      fail(i, "uses-pinned", `\`uses: ${ref}\` is not pinned to a full commit SHA (or a sha256 image digest)`);
    }
  });
  scan.forEach((line, i) => {
    if (/toJSON\(\s*secrets\s*\)/i.test(line)) fail(i, "no-secrets-dump", "`toJSON(secrets)` exposes every secret");
    if (/^\s*secrets:\s*inherit\s*$/.test(line)) fail(i, "no-secrets-dump", "`secrets: inherit` passes every secret to a called workflow");
  });
  const stagingRefs = [];
  scan.forEach((line, i) => {
    for (const name of stagingSecretsIn(line)) stagingRefs.push({ line: i, name });
  });

  if (!parsed) return failures.sort((a, b) => a.line - b.line);
  const { doc } = parsed;

  const permissions = entryOf(doc, "permissions");
  if (!permissions) fail(0, "top-level-permissions", "no top-level `permissions:` block (declare the least privilege the token needs)");

  const onEntry = entryOf(doc, "on", "true");
  const triggers = triggersOf(onEntry?.value);
  const onLine = onEntry ? onEntry.line : 0;
  if (triggers.includes("pull_request_target")) {
    fail(onLine, "no-pull-request-target", "`pull_request_target` runs PR code with the base repository's secrets");
  }

  const jobsNode = entryOf(doc, "jobs")?.value;
  const jobs = (jobsNode?.kind === "map" ? jobsNode.entries : []).map((e) => {
    const envEntry = entryOf(e.value, "environment");
    const envNode = envEntry?.value;
    const rawEnvironment = envNode ? (scalarOf(envNode) ?? scalarOf(entryOf(envNode, "name")?.value) ?? "(unnamed)") : null;
    // GitHub Environment names are case-insensitive (04-07c, M-1): every comparison below uses the lower-cased name.
    const environment = rawEnvironment === null ? null : rawEnvironment.trim().toLowerCase();
    return { id: e.key, start: e.line, end: e.end, node: e.value, environment, rawEnvironment, envLine: envEntry ? envEntry.line : e.line };
  });
  // 04-07c (M-1): any job with an Environment makes this a staging workflow, whatever the names involved.
  const usesEnvironment = jobs.some((j) => j.environment !== null);
  const isStaging = STAGING_FILES.has(base) || stagingRefs.length > 0 || usesEnvironment;

  // 04-07c (M-1): literal, known, lower-case Environment names only.
  for (const job of jobs) {
    if (job.rawEnvironment === null) continue;
    if (job.rawEnvironment.includes("${{")) {
      fail(job.envLine, "environment-literal", `job \`${job.id}\` computes its Environment (\`${job.rawEnvironment}\`); name it literally so the policy can see which secrets it gets`);
    } else if (!KNOWN_ENVIRONMENTS.has(job.rawEnvironment)) {
      fail(job.envLine, "environment-known", `job \`${job.id}\` uses Environment \`${job.rawEnvironment}\`; only ${[...KNOWN_ENVIRONMENTS].map((n) => `\`${n}\``).join(", ")} exist (lower case; GitHub matches names case-insensitively)`);
    }
  }
  // 04-07c (M-1): no computed index into `secrets`.
  for (const line of dynamicSecretLines(scan.join("\n"))) {
    fail(line, "no-dynamic-secret", "`secrets` is indexed by a computed value; read secrets only as `secrets.NAME` or `secrets['NAME']`");
  }
  // 04-07c (L-2): a workflow_run job proves the run it reacts to is this repository's own, from the pinned file and a
  // schedule or dispatch (never a PR-driven event).
  if (triggers.includes("workflow_run")) {
    for (const job of jobs) {
      const ifEntry = entryOf(job.node, "if");
      for (const problem of workflowRunGuardProblems(ifEntry ? scalarOf(ifEntry.value) : undefined)) {
        fail(ifEntry ? ifEntry.line : job.start, "workflow-run-pinned", `workflow_run job \`${job.id}\` ${problem}`);
      }
    }
  }

  if (isStaging) {
    for (const t of triggers.filter((t) => !STAGING_TRIGGERS.has(t))) {
      fail(onLine, "staging-no-pr-trigger", `staging workflow triggers on \`${t}\`; staging runs only from main or feature/v2 (push, schedule, dispatch)`);
    }
  }
  permissionProblems(permissions?.value, "the workflow", isStaging, permissions?.line ?? 0, fail);

  for (const ref of stagingRefs) {
    const job = jobs.find((j) => ref.line >= j.start && ref.line < j.end);
    if (!job) {
      fail(ref.line, "staging-secret-needs-environment", `secrets.${ref.name} is referenced outside a job (workflow-level); scope it to a step of a job with \`environment:\``);
    } else if (!job.environment) {
      fail(ref.line, "staging-secret-needs-environment", `job \`${job.id}\` uses secrets.${ref.name} without declaring \`environment:\``);
    }
  }

  // 2026-12-25: a third-party runner never sees a credential.
  for (const job of jobs) {
    const runsOn = entryOf(job.node, "runs-on");
    if (!runsOn) continue; // a reusable-workflow call: the called file's own jobs are checked
    const label = scalarOf(runsOn.value);
    if (label === GITHUB_RUNNER) continue;
    if (label !== MANAGED_RUNNER) {
      fail(runsOn.line, "managed-runner-scope", `job \`${job.id}\` runs on \`${label ?? "(not a plain label)"}\`; use \`${GITHUB_RUNNER}\` or \`${MANAGED_RUNNER}\``);
      continue;
    }
    const where = `job \`${job.id}\` runs on the managed runner`;
    if (job.environment || isStaging) fail(runsOn.line, "managed-runner-scope", `${where} but is privileged (an \`environment:\` or a staging workflow); use \`${GITHUB_RUNNER}\``);
    scan.forEach((line, i) => {
      const outside = !jobs.some((j) => i >= j.start && i < j.end);
      if ((outside || (i >= job.start && i < job.end)) && /\$\{\{[^}]*\bsecrets\b/i.test(line)) fail(i, "managed-runner-scope", `${where} and may not read a secret`);
    });
    const grants = [permissions?.value, entryOf(job.node, "permissions")?.value].flatMap((n) => (n?.kind === "map" ? n.entries.map((e) => scalarOf(e.value)) : [scalarOf(n)]));
    if (grants.some((g) => g === "write" || g === "write-all")) fail(runsOn.line, "managed-runner-scope", `${where} and may not have a \`write\` permission`);
  }

  // 04-05a (R-48): the reviewer-free backup Environment belongs to backup.yml alone.
  for (const job of jobs) {
    if (job.environment === BACKUP_ENVIRONMENT && !BACKUP_FILES.has(base)) {
      fail(job.start, "staging-backup-environment-scope", `job \`${job.id}\` uses Environment \`${BACKUP_ENVIRONMENT}\` (no reviewer, backup secrets); only backup.yml may`);
    }
  }

  // 04-06 (R-28, T-04-15): read-only Environment, read-only secrets; staging jobs from main or feature/v2; the ops report
  // in the read-only Environment only.
  scan.forEach((line, i) => {
    const job = jobs.find((j) => i >= j.start && i < j.end);
    if (!job || !READONLY_ENVIRONMENTS.has(job.environment)) return;
    for (const m of line.matchAll(ANY_SECRET)) {
      const name = (m[1] ?? m[2]).toUpperCase();
      if (!READONLY_SECRET_NAME.test(name)) {
        fail(i, "staging-readonly-secrets-ro", `job \`${job.id}\` in Environment \`${job.environment}\` uses secrets.${name}; only read-only credentials (names ending in _RO) belong there`);
      }
    }
  });
  // C4: secrets per family, and the reviewer-free demo-reset holds no write database URL.
  scan.forEach((line, i) => {
    const job = jobs.find((j) => i >= j.start && i < j.end);
    const family = job ? ENVIRONMENT_FAMILY.get(job.environment) : undefined;
    for (const m of line.matchAll(ANY_SECRET)) {
      const name = (m[1] ?? m[2]).toUpperCase();
      const where = job ? `job \`${job.id}\`${job.environment ? ` (Environment \`${job.environment}\`)` : ""}` : "the workflow level";
      if (family === "production" && !/^PRODUCTION_/.test(name)) {
        fail(i, "environment-family", `${where} uses secrets.${name}; a production job reads only PRODUCTION_* secrets`);
      } else if (family === "demo" && !/^DEMO_/.test(name)) {
        fail(i, "environment-family", `${where} uses secrets.${name}; a demo job reads only DEMO_* secrets`);
      } else if (family !== "production" && /PRODUCTION/i.test(name)) {
        fail(i, "environment-family", `${where} uses secrets.${name}; only a job in a production Environment may name a production secret`);
      } else if (family !== "demo" && /DEMO/i.test(name)) {
        fail(i, "environment-family", `${where} uses secrets.${name}; only a job in a demo Environment may name a demo secret`);
      }
      if (job?.environment === DEMO_RESET_ENVIRONMENT && /DB_URL/i.test(name) && !READONLY_SECRET_NAME.test(name)) {
        fail(i, "demo-reset-scope", `job \`${job.id}\` in Environment \`${DEMO_RESET_ENVIRONMENT}\` (no reviewer) uses secrets.${name}; only a read-only database URL (_RO) belongs there`);
      }
    }
  });
  if (jobs.some((j) => j.environment) && entryOf(doc, "defaults")) {
    fail(entryOf(doc, "defaults").line, "environment-job-hardening", "the workflow sets `defaults:` and has Environment jobs; their exact-ref step must run in the default shell");
  }
  const families = new Set(jobs.map((j) => ENVIRONMENT_FAMILY.get(j.environment)).filter(Boolean));
  if (families.size > 1) {
    fail(jobs.find((j) => j.environment)?.envLine ?? 0, "environment-family", `the workflow uses Environments of ${[...families].sort().join(" and ")}; one workflow serves one environment family`);
  }
  for (const job of jobs) {
    // Every Environment job (a computed name is refused above and still checked here, as a staging job).
    if (!job.environment) continue;
    const onMain = MAIN_ENVIRONMENTS.has(job.environment);
    const ifEntry = entryOf(job.node, "if");
    const condition = ifEntry ? scalarOf(ifEntry.value) : undefined;
    const ifLine = ifEntry ? ifEntry.line : job.start;
    const problem = onMain ? mainGuardProblem(condition) : stagingGuardProblem(condition);
    if (problem) fail(ifLine, onMain ? "main-only" : "staging-branch-only", `${onMain ? "main" : "staging"} job \`${job.id}\` ${problem}`);
    const conjuncts = condition === undefined ? [] : topLevelConjuncts(unwrapExpression(condition));
    // C4: production and demo are started by hand only; the reviewer-free demo reset only by its schedule.
    if (onMain && !conjuncts.some((c) => DISPATCH_CONJUNCT.test(c))) {
      fail(ifLine, "main-dispatch-only", `main job \`${job.id}\` must require \`github.event_name == 'workflow_dispatch'\` in its \`if:\` (production and demo are started by hand)`);
    }
    const stagingPlan = job.id === PLAN_JOB && job.environment === READONLY_ENVIRONMENT;
    if ((job.environment === STAGING_ENVIRONMENT || stagingPlan) && !conjuncts.some((c) => ACTIVE_BRANCH_CONJUNCT.test(c))) {
      fail(ifLine, "staging-active-branch", `job \`${job.id}\` in Environment \`${job.environment}\` must require \`github.ref_name == github.event.repository.default_branch\` in its \`if:\` (one release is never migrated from both branches)`);
    }
    // PR #111 review: a status function or continue-on-error would run the job after its plan failed, or hide a failure.
    if (condition !== undefined && STATUS_FUNCTION.test(condition)) {
      fail(ifLine, "environment-job-if", `job \`${job.id}\` (Environment \`${job.environment}\`) uses a status function in its \`if:\`; it would run after a job it needs failed or was skipped`);
    }
    const tolerant = entryOf(job.node, "continue-on-error");
    if (tolerant) fail(tolerant.line, "environment-job-if", `job \`${job.id}\` (Environment \`${job.environment}\`) sets \`continue-on-error:\`; a refused gate must fail the run`);
    // 04-07c (L-3): the `if:` compares case-insensitively; the first step re-checks the ref case-sensitively.
    const stepsNode = entryOf(job.node, "steps")?.value;
    const first = stepsNode?.kind === "seq" ? stepsNode.items[0] : undefined;
    const firstRun = first ? scalarOf(entryOf(first.value, "run")?.value) : undefined;
    const extraKeys = first ? ["if", "shell", "continue-on-error", "uses", "env"].filter((k) => entryOf(first.value, k)) : [];
    const stepRule = onMain ? "main-exact-ref-step" : "staging-exact-ref-step";
    const refTest = onMain ? '[ "$GITHUB_REF" = "refs/heads/main" ]' : '[ "$GITHUB_REF" = "refs/heads/main" ] || [ "$GITHUB_REF" = "refs/heads/feature/v2" ]';
    if (firstRun === undefined || !(onMain ? MAIN_EXACT_REF_STEP : STAGING_EXACT_REF_STEP).test(firstRun.trim())) {
      fail(first ? first.line : job.start, stepRule, `${onMain ? "main" : "staging"} job \`${job.id}\` must start with the step \`${refTest} || { echo "wrong ref" >&2; exit 1; }\` (GitHub's \`==\` ignores case; bash \`=\` does not)`);
    } else if (extraKeys.length) {
      fail(first.line, stepRule, `the exact-ref step of ${onMain ? "main" : "staging"} job \`${job.id}\` sets \`${extraKeys.join("`, `")}\`; it must run unconditionally in the default shell`);
    }
    // C4: which commit a privileged job runs. demo-reset checks out main (its schedule runs on the default branch); every other
    // Environment job runs the commit its branch rule admitted (no `ref:`).
    const isReset = job.environment === DEMO_RESET_ENVIRONMENT;
    for (const step of stepsNode?.kind === "seq" ? stepsNode.items : []) {
      const uses = scalarOf(entryOf(step.value, "uses")?.value);
      if (!uses || !/^actions\/checkout@/.test(uses)) continue;
      const refEntry = entryOf(entryOf(step.value, "with")?.value, "ref");
      const ref = refEntry ? scalarOf(refEntry.value) : undefined;
      if (isReset && ref !== "refs/heads/main") {
        fail(step.line, "demo-reset-scope", `job \`${job.id}\` in Environment \`${DEMO_RESET_ENVIRONMENT}\` must check out \`ref: refs/heads/main\` (the scheduled reset runs main's code)`);
      } else if (!isReset && refEntry) {
        fail(refEntry.line, "checkout-ref", `job \`${job.id}\` (Environment \`${job.environment}\`) sets \`ref:\` on a checkout; it must run the commit its branch rule admitted`);
      }
    }
    // C4 review (L2, L3): nothing may neutralise the exact-ref step or run code from outside this commit next to an
    // Environment's secrets.
    if (entryOf(job.node, "defaults")) fail(entryOf(job.node, "defaults").line, "environment-job-hardening", `job \`${job.id}\` (Environment \`${job.environment}\`) sets \`defaults:\`; the exact-ref step must run in the default shell`);
    for (const key of ["container", "services"]) {
      const e = entryOf(job.node, key);
      if (e) fail(e.line, "environment-job-hardening", `job \`${job.id}\` (Environment \`${job.environment}\`) sets \`${key}:\`; Environment jobs run on the bare runner`);
    }
    for (const envEntry of [entryOf(job.node, "env"), ...(stepsNode?.kind === "seq" ? stepsNode.items.map((st) => entryOf(st.value, "env")) : [])]) {
      for (const e of envEntry?.value?.kind === "map" ? envEntry.value.entries : []) {
        if (/^(GITHUB|RUNNER)_/i.test(e.key)) fail(e.line, "environment-job-hardening", `job \`${job.id}\` sets \`${e.key}\` in \`env:\`; GITHUB_* and RUNNER_* come from the runner only`);
      }
    }
    for (const step of stepsNode?.kind === "seq" ? stepsNode.items : []) {
      const usesStep = scalarOf(entryOf(step.value, "uses")?.value);
      if (usesStep && usesStep.startsWith("./")) fail(step.line, "environment-job-hardening", `job \`${job.id}\` (Environment \`${job.environment}\`) runs the local action \`${usesStep}\`; Environment jobs use pinned actions and \`run:\` only`);
      if (usesStep && /^actions\/checkout@/.test(usesStep) && entryOf(entryOf(step.value, "with")?.value, "repository")) {
        fail(step.line, "environment-job-hardening", `job \`${job.id}\` checks out another \`repository:\`; Environment jobs run this repository only`);
      }
      const stepIf = scalarOf(entryOf(step.value, "if")?.value);
      if (stepIf && /\b(always|failure|cancelled)\s*\(/i.test(stepIf)) {
        const stepText = raw.slice(step.line, step.end).join("\n");
        if (entryOf(step.value, "run") || /\bsecrets\b/i.test(stepText)) {
          fail(step.line, "environment-job-hardening", `job \`${job.id}\` has a step with a status function in its \`if:\` that runs a script or reads a secret; it would run after the exact-ref step failed`);
        }
      }
    }
    if (isReset) {
      if (!DEMO_RESET_FILES.has(base)) {
        fail(job.start, "demo-reset-scope", `job \`${job.id}\` uses Environment \`${DEMO_RESET_ENVIRONMENT}\` (no reviewer, demo secrets); only demo.yml may`);
      }
      if (!conjuncts.some((c) => SCHEDULE_CONJUNCT.test(c))) {
        fail(ifLine, "demo-reset-scope", `job \`${job.id}\` in Environment \`${DEMO_RESET_ENVIRONMENT}\` must require \`github.event_name == 'schedule'\` in its \`if:\` (a dispatched reset goes through the reviewed \`demo\` Environment)`);
      }
      if (!conjuncts.includes("vars.DEMO_RESET_ENABLED == 'true'")) {
        fail(ifLine, "demo-reset-scope", `job \`${job.id}\` in Environment \`${DEMO_RESET_ENVIRONMENT}\` must require \`vars.DEMO_RESET_ENABLED == 'true'\` in its \`if:\` (the PO's switch for the daily reset)`);
      }
    }
  }
  if (READONLY_ONLY_FILES.has(base)) {
    for (const job of jobs) {
      if (job.environment !== READONLY_ENVIRONMENT) {
        fail(job.start, "ops-report-read-only", `job \`${job.id}\` must run in Environment \`${READONLY_ENVIRONMENT}\` (read-only role), not \`${job.environment ?? "none"}\``);
      }
    }
  }

  // 04-00 (L-5): in staging.yml (C4: and production.yml, demo.yml) the approval of `migrate` is preceded by the
  // read-only plan.
  // PR #111 review: and of every job that runs `db push`, whatever the job or the file is called.
  const stepsOf = (job) => {
    const node = entryOf(job.node, "steps")?.value;
    return node?.kind === "seq" ? node.items : [];
  };
  const runOf = (step) => scalarOf(entryOf(step.value, "run")?.value) ?? "";
  const scriptOf = (job) => stepsOf(job).map(runOf).join("\n");
  const pushes = jobs.filter((j) => stepsOf(j).some((s) => migrates(runOf(s))));
  const PLAN_ENVIRONMENT = PLAN_ENVIRONMENTS.get(base) ?? pushes.map((j) => `${ENVIRONMENT_FAMILY.get(j.environment) ?? "staging"}-readonly`)[0];
  if (PLAN_ENVIRONMENT) {
    const plan = jobs.find((j) => j.id === PLAN_JOB);
    for (const migrate of jobs.filter((j) => pushes.includes(j) || (PLAN_ENVIRONMENTS.has(base) && j.id === MIGRATE_JOB))) {
      const needsNode = entryOf(migrate.node, "needs")?.value;
      const needs = needsNode ? (needsNode.kind === "seq" ? needsNode.items.map((it) => scalarOf(it.value)) : [scalarOf(needsNode)]) : [];
      if (!needs.includes(PLAN_JOB)) {
        fail(migrate.start, "staging-plan-before-migrate", `job \`${migrate.id}\` must declare \`needs: ${PLAN_JOB}\` (the pending migrations are listed and checked first)`);
      }
      if (!plan) {
        fail(migrate.start, "staging-plan-before-migrate", `no \`${PLAN_JOB}\` job: \`${migrate.id}\` must be preceded by the read-only plan in \`${PLAN_ENVIRONMENT}\``);
      }
    }
    if (plan && plan.environment !== PLAN_ENVIRONMENT) {
      fail(plan.start, "staging-plan-before-migrate", `job \`${PLAN_JOB}\` must run in Environment \`${PLAN_ENVIRONMENT}\` (read-only, no reviewer), not \`${plan.environment ?? "none"}\``);
    }
  }

  // Hardening after PR #111: the plan's verdict and count come from migration-plan.mjs and nothing else.
  const matches = (step, guard) => {
    const env = entryOf(step.value, "env")?.value;
    const entries = env?.kind === "map" ? env.entries : [];
    return (
      step.value?.kind === "map" &&
      step.value.entries.every((e) => ["name", "env", "run"].includes(e.key) || (e.key in (guard.keys ?? {}) && scalarOf(e.value) === guard.keys[e.key])) &&
      Object.keys(guard.keys ?? {}).every((k) => entryOf(step.value, k)) &&
      guard.run.test(runOf(step).trim()) &&
      entries.length === Object.keys(guard.env).length &&
      entries.every((e) => scalarOf(e.value) === guard.env[e.key])
    );
  };
  for (const plan of jobs.filter((j) => j.id === PLAN_JOB && (PLAN_ENVIRONMENT || READONLY_ENVIRONMENTS.has(j.environment)))) {
    const family = ENVIRONMENT_FAMILY.get(PLAN_ENVIRONMENT ?? plan.environment);
    const steps = stepsOf(plan);
    if (!steps.some((s) => matches(s, planGuard(family)))) {
      fail(plan.start, "release-plan-step", `job \`${PLAN_JOB}\` must run the exact migration-plan.mjs step for ${family} (its \`env:\` and${family === "staging" ? "" : " \`id: plan\` and"} script unchanged, no other key)`);
    }
    const outputs = entryOf(plan.node, "outputs");
    const entries = outputs?.value?.kind === "map" ? outputs.value.entries : [];
    const wanted = family === "staging" ? 0 : 1;
    if (entries.length !== wanted || entries.some((e) => e.key !== "pending" || scalarOf(e.value) !== PENDING_OUTPUT)) {
      fail(outputs?.line ?? plan.start, "release-plan-step", `job \`${PLAN_JOB}\` must have ${wanted ? `exactly one output, \`pending: ${PENDING_OUTPUT}\`` : "no outputs"} (the count is never written by hand)`);
    }
    for (const s of steps.filter((s) => /GITHUB_(?:OUTPUT|ENV|PATH)\b|::(?:set-output|set-env|add-path)/i.test(runOf(s)))) {
      fail(s.line, "release-plan-step", `job \`${PLAN_JOB}\` writes a step output, variable or path in \`run:\`; only migration-plan.mjs reports the count`);
    }
  }

  // PR #111 review: queueing. The workflow level only: a job-level group would let the plan and the write interleave.
  const concurrencyProblem = (node, where) => {
    const cancel = scalarOf(entryOf(node, "cancel-in-progress")?.value);
    if (!node || node.kind !== "map" || !scalarOf(entryOf(node, "group")?.value)) return `${where} has no \`concurrency:\` with a \`group\``;
    if (cancel !== "false") return `${where} must set \`cancel-in-progress: false\` (a running or approved change is never cancelled)`;
    return undefined;
  };
  if (usesEnvironment) {
    const entry = entryOf(doc, "concurrency");
    const line = entry?.line ?? 0;
    const problem = concurrencyProblem(entry?.value, "a workflow with Environment jobs");
    if (problem) fail(line, "environment-concurrency", problem);
    else if (pushes.length && scalarOf(entryOf(entry.value, "queue")?.value) !== "max") {
      fail(line, "environment-concurrency", "a workflow that migrates must set `queue: max`: by default a newer run drops the waiting one, a queued migration included");
    }
    // One literal queue per hosted environment, whatever the file, and no second one inside a job.
    const wanted = families.has("production") ? "production" : families.has("demo") ? "demo" : jobs.some((j) => j.environment === STAGING_ENVIRONMENT) ? STAGING_GROUP : undefined;
    const group = scalarOf(entryOf(entry?.value, "group")?.value);
    if (!problem && wanted !== undefined && group !== wanted) {
      fail(line, "environment-concurrency", `the concurrency group must be exactly \`${wanted}\`, not \`${group}\`: another group could change the same environment at the same time`);
    }
    for (const job of jobs) {
      const own = entryOf(job.node, "concurrency");
      const ownProblem = own && (wanted !== undefined ? `job \`${job.id}\` sets its own \`concurrency:\`; the workflow's group is the only queue` : concurrencyProblem(own.value, `job \`${job.id}\``));
      if (ownProblem) fail(own.line, "environment-concurrency", ownProblem);
    }
  }

  // PR #111 review: the gates of a hand-started write, by exact command.
  for (const job of jobs) {
    const steps = stepsOf(job);
    const script = scriptOf(job);
    const textOf = (step) => raw.slice(step.line, step.end).join("\n");
    const indexOf = (test) => {
      const i = steps.findIndex(test);
      return i === -1 ? steps.length : i;
    };
    const firstMigration = indexOf((s) => migrates(runOf(s)));
    const firstSecret = indexOf((s) => /\bsecrets\b/i.test(textOf(s)));
    const require = (guard, before, why) => {
      const at = steps.findIndex((s) => matches(s, guard));
      if (at === -1 || at >= before) {
        const env = Object.entries(guard.env).map(([k, v]) => `${k}: ${v}`).join(", ");
        fail(job.start, guard.rule, `job \`${job.id}\` ${why}: it must run the step \`${guard.shown}\` (env ${env}; no other key) before ${before === firstMigration && before !== firstSecret ? "its first migration command" : "its first secret"}`);
      }
      return at;
    };
    const needsNode = entryOf(job.node, "needs")?.value;
    const needs = needsNode ? (needsNode.kind === "seq" ? needsNode.items.map((it) => scalarOf(it.value)) : [scalarOf(needsNode)]) : [];

    if (job.environment === "production" || job.environment === "demo") {
      require(GUARDS.confirm, firstSecret, "writes to a hosted environment by hand without the typed confirmation");
      require(GUARDS.greenRun, firstSecret, "writes to a hosted environment by hand without checking for a green full run");
    }
    if (job.environment === "ai-eval") require(AI_EVAL_CONFIRM, firstSecret, "makes paid AI calls without the typed confirmation");
    if (/\bseed-staging\b/.test(script)) require(GUARDS.confirmStagingReset, firstSecret, "deletes the staging demo clinic without the typed confirmation");
    const family = ENVIRONMENT_FAMILY.get(job.environment);
    // Migrations: one exact step per environment, so the URL always comes from the target guard and no flag is added.
    for (const step of steps.filter((s) => migrates(runOf(s)))) {
      if (!(family in FAMILY_ENV) || !matches(step, migrationGuard(family))) {
        fail(step.line, "migration-command", `job \`${job.id}\` runs a migration command that is not the exact \`db push --db-url\` step of its environment (URL and password from target-guard.mjs, then --dry-run or --yes)`);
      }
    }
    for (const step of job.environment ? steps.filter((s) => REWRITES.test(plainWords(runOf(s)))) : []) {
      fail(step.line, "migration-command", `job \`${job.id}\` (Environment \`${job.environment}\`) runs \`db reset\`, \`migration down\`, \`migration repair\` or \`migration squash\`; a hosted database is only ever migrated forward`);
    }
    for (const step of steps.filter((s) => /--include-all\b/.test(plainWords(runOf(s))))) {
      fail(step.line, "migration-command", `job \`${job.id}\` uses \`--include-all\`, which applies migrations older than the newest applied one`);
    }
    if ((family === "production" || family === "demo") && pushes.includes(job)) {
      require(firstRunGuard(family), firstMigration, "migrates without checking that a first run meets an empty database");
    }
    if (family === "production" && pushes.includes(job)) {
      require(GUARDS.backupGate, firstMigration, "migrates production without the fresh-backup gate");
    }
    // `seed:demo` is the npm script of the same file; tsx also runs it without the extension.
    const seedsDemo = (text) => /\bseed[-:]demo\b/.test(plainWords(text));
    if (/\breference-data\b/.test(script)) {
      require(GUARDS.schemaCurrent, firstSecret, "loads data with the newest code without checking that 0 migrations are pending");
      if (!needs.includes(PLAN_JOB)) fail(job.start, "release-schema-current", `job \`${job.id}\` must declare \`needs: ${PLAN_JOB}\` (it reads the plan's pending count)`);
    }
    if (seedsDemo(script) || job.environment === DEMO_RESET_ENVIRONMENT) {
      const at = require(GUARDS.demoRelease, firstSecret, "builds the demo clinics without the code of the release demo runs");
      const checked = steps.findIndex((s) => matches(s, DEMO_RELEASE_PLAN));
      if (checked <= at || checked >= indexOf((s) => seedsDemo(runOf(s)))) {
        fail(job.start, "demo-release-code", `job \`${job.id}\` must run \`migration-plan.mjs --env demo\` (read-only URL) after \`${GUARDS.demoRelease.shown}\` and before the seed: a database newer than the release is refused before anything is deleted`);
      }
      if (at !== -1 && steps.slice(at + 1).some((s) => /^actions\/checkout@/.test(scalarOf(entryOf(s.value, "uses")?.value) ?? "") || /\bgit\b/.test(runOf(s)))) {
        fail(job.start, "demo-release-code", `job \`${job.id}\` changes the checked-out commit after \`${GUARDS.demoRelease.shown}\``);
      }
    }
  }

  for (const job of jobs) {
    const permEntry = entryOf(job.node, "permissions");
    if (permEntry) permissionProblems(permEntry.value, `job \`${job.id}\``, isStaging, permEntry.line, fail);
    const stepsNode = entryOf(job.node, "steps")?.value;
    const steps = stepsNode?.kind === "seq" ? stepsNode.items : [];

    // Staging secrets only in a step's `env:`.
    const stepEnvRanges = steps
      .map((s) => entryOf(s.value, "env"))
      .filter(Boolean)
      .map((e) => [e.line, e.end]);
    for (const ref of stagingRefs.filter((r) => r.line >= job.start && r.line < job.end)) {
      if (!stepEnvRanges.some(([a, b]) => ref.line >= a && ref.line < b)) {
        fail(ref.line, "staging-secret-step-scope", `job \`${job.id}\` references secrets.${ref.name} outside a step's \`env:\`; give it only to the step that needs it`);
      }
    }

    const privileged = Boolean(job.environment) || isStaging;
    for (const step of steps) {
      const uses = scalarOf(entryOf(step.value, "uses")?.value);
      const withNode = entryOf(step.value, "with")?.value;
      const run = entryOf(step.value, "run");
      const runText = scalarOf(run?.value) ?? "";

      for (const m of runText.matchAll(EXPRESSION)) {
        const expr = m[1].trim();
        if (UNTRUSTED_IN_RUN.test(expr)) {
          fail(run.line, "run-no-untrusted-expression", `\`run:\` in job \`${job.id}\` interpolates \`\${{ ${expr} }}\`; pass it through \`env:\` and quote the variable`);
        } else if (isStaging) {
          fail(run.line, "run-no-untrusted-expression", `\`run:\` in staging job \`${job.id}\` interpolates \`\${{ ${expr} }}\`; staging scripts read values from \`env:\` only`);
        }
      }

      // 04-00 (L-7): a database URL printed for a CLI carries no password in a staging workflow.
      if (isStaging) {
        runText.split("\n").forEach((cmd) => {
          if (/--print-db-url\b/.test(cmd) && !/--no-password\b/.test(cmd)) {
            fail(run.line, "staging-db-url-no-password", `\`run:\` in staging job \`${job.id}\` uses \`--print-db-url\` without \`--no-password\`; pass the password as PGPASSWORD (\`--print-pgpassword\`), never in argv`);
          }
        });
      }

      if (!privileged) continue;
      if (uses && /^actions\/cache(\/|@)/.test(uses)) {
        fail(step.line, "privileged-no-cache", `privileged job \`${job.id}\` restores a cache (\`${uses.split("@")[0]}\`); no restored file may run next to a staging secret`);
      }
      const cacheInput = entryOf(withNode, "cache");
      if (cacheInput && (scalarOf(cacheInput.value) ?? "") !== "") {
        fail(cacheInput.line, "privileged-no-cache", `privileged job \`${job.id}\` sets \`cache:\` on \`${uses ?? "a step"}\`; no restored cache in a privileged job`);
      }
      if (uses && /^actions\/checkout@/.test(uses) && scalarOf(entryOf(withNode, "persist-credentials")?.value) !== "false") {
        fail(step.line, "privileged-checkout-no-persist", `privileged job \`${job.id}\` checks out without \`persist-credentials: false\``);
      }
      runText.split("\n").forEach((cmd) => {
        if (INSTALL_COMMAND.test(cmd) && !/--ignore-scripts\b/.test(cmd)) {
          fail(run.line, "privileged-ignore-scripts", `privileged job \`${job.id}\` runs \`${INSTALL_COMMAND.exec(cmd)[1]}\` without \`--ignore-scripts\``);
        }
      });
    }
  }

  return failures.sort((a, b) => a.line - b.line);
}

function defaultFiles() {
  const dir = path.join(REPO_ROOT, ".github/workflows");
  return fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => path.join(dir, f));
}

function main(argv) {
  if (argv.some((a) => a.startsWith("-"))) {
    console.error("usage: node scripts/ci/workflow-policy.mjs [<file.yml> ...]");
    return 2;
  }
  const files = argv.length ? argv.map((f) => path.resolve(f)) : defaultFiles();
  const failures = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      console.error(`workflow-policy: cannot read ${file}`);
      return 2;
    }
    failures.push(...checkWorkflow(path.relative(REPO_ROOT, file), text));
  }
  if (failures.length) {
    for (const f of failures) console.error(`workflow-policy: FAIL ${f.file}:${f.line} [${f.rule}] ${f.message}`);
    console.error(`workflow-policy: ${failures.length} problem(s) in ${files.length} workflow(s)`);
    return 1;
  }
  console.log(`workflow-policy: PASS (${files.length} workflow(s))`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main(process.argv.slice(2)));
}
