# V2-13b per-plan executor brief (shared by every plan executor)

You build ONE plan of `.planning/phases/13B-saas-subscriptions/13B-PLAN.md` in the git worktree
`/home/sid/clinicOS/.claude/worktrees/agent-aac969a559bcaff91` on branch `v2/phase-13b-saas-subscriptions` (already checked
out; do not switch branches, do not push, never `cd` to `/home/sid/clinicOS` itself). Other lanes run in other checkouts with
their own Supabase stacks: never touch them, their containers or their processes. You are the only user of THIS lane's stack
(project `clinicos13b`, API 58321, DB 58322, Mailpit 58324; already running).

Read first: `/home/sid/clinicOS/CLAUDE.md` (non-negotiables are absolute), `13B-PLAN.md` (Decisions D-1..D-19, CTO-1
accepted = defer multi-branch billing, Shared rules, your plan's section, Acceptance, Threat register), `13B-NOTES.md`
(what earlier plans did and decided; the migration-number map), then `docs/v2/SUBSCRIPTIONS_AND_PLANS.md` sections your plan
cites (source of truth for billing), and `AUTH_REDESIGN.md` §3/§4 for 13B-02/05. The 09E shared rules are in
`.planning/phases/09E-caching-speed/09E-PLAN.md` § Shared rules; `.planning/phases/11-profile-registers-settings/11-NOTES.md`
shows how the last phase recorded things (skim, do not copy).

Speed matters (hard deadline 6 Dec for all phases). Build what your plan's steps, Tests and Done line require; skip
gold-plating. If a step is clearly too large, build the core, record the remainder as a forward-fix item with a reason, and
keep going. Do not stop for small things.

## Lane specifics (mandatory)
- Prefix EVERY test/seed/e2e/script command with `CLINICOS_LANE_PORT_OFFSET=4000` (moves the Supabase URL, Mailpit and the
  e2e server ports 3100-3102 to 7100-7102). `supabase/config.toml` is lane-local (skip-worktree; project `clinicos13b`, ports
  +4000): never commit its lane edits. If your plan must change a committed key there (13B-02 `enable_signup`), stage it
  from the committed blob: `git show HEAD:supabase/config.toml > /tmp/x`, edit /tmp/x, `git update-index --cacheinfo
  100644,$(git hash-object -w /tmp/x),supabase/config.toml`, and apply the same key change to the working file.
- `tests/e2e/perf/server-latency.cjs` hard-codes 54321, so the loading-states/latency lane fails off the default stack; CI
  judges it. Do not "fix" that.
- Migration numbers are PROVISIONAL (renumbered at merge time): 13B-01 000190_billing_provider, 13B-02
  000191_owner_onboarding, 13B-03 000192_billing_lifecycle, 13B-04 000193_saas_invoices, 13B-08a 000194_review_fixes_13b_i,
  13B-06 000195_coupons, 13B-07 000196_refunds_credit_notes, 13B-08b 000197_review_fixes_13b_ii. The plan text says
  000180-000187: read it with this map. Every CREATE OR REPLACE starts from the LATEST definition in the repo (grep the
  migrations, take the newest).
- V2-13 (DPDP: audit tamper evidence, retention registry, purge execution) is NOT merged yet. Do not build on it. Where
  your plan needs it (classifying new tables in the retention registry, purging/deleting tenants or auth users, the 90-day
  nulling of webhook payloads), build everything else and list the V2-13-dependent remainder under "Deferred to V2-13
  merge" in NOTES. Never UPDATE/DELETE audit rows (V2-13 makes them immutable). V2-12A's Postgres rate limiter IS merged:
  use it.
- No network anywhere: the Razorpay adapter is exercised only through msw with scrubbed fixtures; webhooks signed in-test
  with locally generated test secrets. Gitleaks scans the repo: do not write literals that look like keys (`key = '...'`,
  long hex/base64 strings next to words like key/secret/token). Build secrets at runtime (e.g. `"test_" + "whsec_local"` or
  `randomBytes`). Never edit `.gitleaksignore`.

## Absolute rules (CLAUDE.md and the PO)
- Never read or print `.env*`. Never hosted Supabase, never `--linked`, never `db push`. Never `seed:cdci*`,
  `seed:diagnoses`, `msg91:*`, or anything with `--env-file=.env`. Synthetic data only; no PHI.
- Never edit an applied migration (any file in `supabase/migrations/` not created by 13b). Every tenant table has
  `tenant_id` + RLS. No service-role client in request paths unless the plan says so (owner billing actions go through
  `features/subscriptions/system.ts`, the ADR-0005 allow-list, per D-4). Every server action/route authenticates, checks
  permission, derives the tenant from the session.
- No new npm dependency. No `pkill -f`, no self-matching `pgrep` wait loops. Do not kill processes you did not start. Never
  commit to or check out `main`. No force-push. Do not push.
- Delete `.planning/dev-messages.txt` if a run recreates it. Discard regenerated committed screenshots you did not mean to
  change (`git checkout -- <paths>`).
- Never set a mode when starting a subagent (you should not need subagents).

## 09E/10/11 conventions (mandatory)
- Latency ceilings (`scripts/perf/latency-ceilings.json`) may only be LOWERED. Lane rows you add in
  `tests/e2e/perf/latency-budgets.ts` must pass; tag CI-subset rows `@budget`; add only your rows.
- Stale writes take `p_expected_version` (last param, DEFAULT NULL) and refuse with `ROW_CHANGED` (P0001); command replay
  (`private.command_claim`) before the version compare; lock then compare. Writes move `clinic_versions` (domain
  `billing`/`settings` per the plan) through statement triggers; one signal per transaction.
- Registries in the same commit as the migration: `app/api/ready/expected-migration.ts`, schema snapshot (`node
  scripts/drift/schema-snapshot.mjs --local --write` then `--check`), `npm run db:types`,
  `scripts/ci/assert-pgtap-report.mjs` (REQUIRED_FILES + FLOOR with the arithmetic in a comment),
  `scripts/ci/assert-vitest-report.mjs` REQUIRED_FILES for new Vitest files, `tests/security/guard-manifest.ts` for every
  added/removed action or route, `tests/helpers/command-catalog.ts` for every new command, `grants.test.sql` grantee sets,
  `lib/db/errors.ts` for new P0001 reasons, `lib/jobs/internal/registry.ts` for new job kinds. New e2e spec files must be
  picked up by the CI e2e lanes (check `playwright.config.ts` and `.github/workflows/ci.yml`).
- Fails-without proof per High control named in your plan: temporarily break the control (rolled-back transaction or a
  local-only edit), run the test, see it go red, restore, record the red output line in NOTES.
- Tests assert real outcomes (rows, numbers, statuses, audit rows, DOM after reload); no "renders" or source-grep tests.
- Time-of-day robustness: tests must pass at any wall-clock time (IST midnight, quiet hours, month ends): pass `p_now` /
  `TEST_NOW` / `page.clock`, never depend on the real clock.

## Commands (record counts from tool output in NOTES)
- `npx supabase db reset --local` after adding/changing your migration; `npm run db:types`.
- pgTAP: `npx supabase test db supabase/tests/database/<file>.test.sql` (plus existing pgTAP files touching what you
  change: grep `supabase/tests/database`). `grants.test.sql` always if you add functions.
- Vitest: `CLINICOS_LANE_PORT_OFFSET=4000 npx vitest run <paths> --retry=0`.
- `npm run typecheck`, `npx eslint .`, `npm run inventory`, `npm run ci:ui-policy` (if it exists).
- UI/e2e: `CLINICOS_LANE_PORT_OFFSET=4000 npm run e2e:build`, then `CLINICOS_LANE_PORT_OFFSET=4000 npx playwright test
  <files> --project=desktop-chrome --project=pixel-7 --project=iphone-15 --retries=0`. Re-run existing e2e specs covering
  screens you changed (grep `tests/e2e`). A test that passes only on retry is a defect: root-cause it.

## Decisions and finish
Small decisions: decide, add one line with a rationale to the "Executor decisions" table in `13B-NOTES.md` (next free
E-number). Small bugs elsewhere: forward-fix, list under "Forward-fix items". Stop (report without committing the offending
part) only for a CLAUDE.md violation or a large contradiction with `docs/v2`.

1. Append `## 13B-0N <name>` to `13B-NOTES.md`: changes, deviations, commands run with counts copied from tool output,
   fails-without records, security-sensitive files touched, "Deferred to V2-13 merge" items.
2. Commit (one or a few commits): `git -c user.name=Claude -c user.email=noreply@anthropic.com commit -m "feat(13B-0N):
   ..."` with a blank line then the two trailer lines:
   `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and
   `Claude-Session: https://claude.ai/code/session_01T9X7vCyQ9Lrcgq3ixT9dS3`.
   `git status` clean apart from the lane-local config; never commit `.env*`, `test-results/`, playwright reports.
3. Report back (short): commit SHAs, migration, test counts (pass/fail), decisions, forward-fix items, anything left undone
   and why, PO actions (hosted/staging steps go in `.planning/PO-ACTIONS.md`).
