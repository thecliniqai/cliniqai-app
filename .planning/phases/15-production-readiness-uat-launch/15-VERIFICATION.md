# V2-15 Production readiness and UAT launch: verification

Every number below comes from tool output in `evidence/`, the lane notes (`lanes/15-C*-NOTES.md`, copied from tool output there) or
the CI run. None are hand-typed: the `{{…}}` values were substituted by a script reading `evidence/summary.json`,
`evidence/static-checks.json` and `evidence/ci-run.json`.

## Gate status

PR-3 (#63) open, stacked on PR #62 (V2-14, G5). Code/docs gate for V2-15 (15-PLAN front matter): PO approval pending. **G6 (UAT
start) is not part of this gate**: it is the PO's go/no-go after the external actions in `.planning/PO-ACTIONS.md` section 6, read
from `G6-CHECKLIST.md`.

## Gate CI evidence

<!-- CI-EVIDENCE: from `node scripts/phase-evidence.mjs .planning/phases/15-production-readiness-uat-launch/evidence --ci-run 49122966898` (evidence/ci-run.json) -->
- CI run `49122966898`: `failure` @ `478a75dfb7acd079b76eb5c557833a144fd5fc5a`; jobs: `security=failure, changes=success, static=success, e2e-latency=success, zap=success, build=success, test-db=success, test-shard 2/3=success, test-shard 1/3=success, e2e-shard 3/6=success, e2e-shard 2/6=success, e2e-shard 4/6=success, e2e-shard 1/6=success, test-shard 3/3=success, e2e-shard 5/6=success, e2e-shard 6/6=success, test=success, e2e=success`.
- The only red job is `security`, step "gitleaks (full history)": `leaks found: 2`, both synthetic test literals in commit
  `ec4dc78b` (`tests/ops/verify-webhook-delivery.spec.ts` lines 49-50, `generic-api-key`). The file builds the values at run time
  since `27b50a83`; the history entries need a PO-approved `.gitleaksignore` entry (agents never edit that file; precedent
  d9b403af). Fingerprints: `ec4dc78b5ee3f6626af0f9d086ca813480184676:tests/ops/verify-webhook-delivery.spec.ts:generic-api-key:49`
  and `…:50`.
- Playwright (CI `e2e` job "Run summary"): per project (passed / flaky / failed / skipped): desktop-chrome 1020/0/0/11; iphone-15 159/0/0/7; pixel-7 512/0/0/375; pwa-ipados 7/0/0/0; setup 48/0/0/0. **Retried to pass (flaky): 0**
- Local evidence (one full run plus static checks, integration stack offset 600 after `stack:recycle` and a db reset):
  `evidence/summary.json`, `evidence/pgtap-run-1.tap`, `evidence/static-checks.json`, `evidence/full-run-1.json`.
<!-- END CI-EVIDENCE -->

## Criteria to proof (15-PLAN plans 15-01..15-06 and close)

| # | Criterion | Artefact that proves it | Result |
|---|---|---|---|
| 1 | Vitest and pgTAP gates pass at their floors, 0 skipped | `evidence/summary.json`; CI `test` job | `evidence at `a7a7c88a` (dirty_worktree=false): vitest 10778/10778 passed, 0 failed, 0 skipped (553 files); pgTAP gate PASS 22469/22469 (136 files, 0 failed)` |
| 2 | Static checks (typecheck, lint, inventory, boundaries) | `evidence/static-checks.json` | `typecheck exit 0, eslint exit 0, inventory exit 0, files_linted 876, p1_34_boundary_messages 0` |
| 3 | 15-01: production env refusals, readiness checker, approval-gated migrate workflow, bootstrap SQL | `tests/prod/*` (in the vitest report), pgTAP `production_guards`; `lanes/15-C1-NOTES.md` (rehearsals `15-C1-migrate-rehearsal*.json`, fails-without records); workflow-policy rules | covered by row 1 + `workflow-policy: PASS (9 workflow(s))` in the CI `static` job |
| 4 | 15-02/15-03: provider verification scripts refuse secret-shaped input; `/api/ready` key mode + rate limit; alert drill fires and clears each alert | `tests/ops/{verify-*,ready-providers,alert-drill,error-events-no-ids,realtime-sizing}.spec.ts`; `lanes/15-C2-NOTES.md` | covered by row 1 |
| 5 | 15-04: production backup stack (template), local restore drill with RPO/RTO | `tests/ops/{backup-production-*,restore-drill*}.spec.ts`; `lanes/15-C3-NOTES.md` phase 2 (lane run: `rpo_seconds: 13`, `rto_seconds: 109`, pgTAP on the restored DB `22386` ok / `0` not ok); nightly `restore-drill` job (after merge) | lane evidence; nightly not yet run |
| 6 | 15-05: k6 at PO-13 scale, LHCI blocking on Today and the consult, route-JS budgets blocking | `lanes/15-C4-NOTES.md` phase 2 + `evidence/c4/`; CI `build` job (`route-js.mjs --enforce --enforce-ceilings`); nightly `k6` and `lhci` jobs (after merge) | k6 p95 156-387 ms per journey, 0.00 % failed; LHCI blocking run exit 0 (Today LCP 5911 ms, consult LCP 4191 ms, both within budget); route JS `50 route(s), 0 over budget (enforced)` |
| 7 | 15-06: `/help` (axe at 360/820/1280), UAT campaign SQL, G6 checklist generator | `tests/e2e/help/help.spec.ts` (CI e2e), `tests/help/support-links.spec.ts`, `tests/ops/g6-checklist.spec.ts`, pgTAP `uat_help_support`; `lanes/15-C5-NOTES.md` | covered by rows 1 and the CI e2e job |
| 8 | Adversarial review with fresh context, one fix round | `reviews/v215-review-adversarial.md` (0 Critical, 0 High, 3 Medium, 6 Low); fixes in `lanes/15-C1-NOTES.md`, `lanes/15-C3-NOTES.md` ("Review fix round") and lead commit `038ccada` (R-7) | all nine findings fixed; S-1/S-2 recorded as unconfirmed |
| 9 | Zero retried tests | CI `e2e` "Run summary"; vitest/pgTAP gates | `0 (CI 49122966898 e2e "Retried to pass (flaky)"; vitest and pgTAP gates 0 failed, 0 skipped)` |
| 10 | Migrations 000205 and 000206 apply from scratch; types, snapshot and EXPECTED_MIGRATION in sync | pgTAP `production_guards`, `uat_help_support`; `tests/ci/schema-snapshot.spec.ts`; `tests/api/readiness-probe-db.spec.ts` | covered by row 1 |
| 11 | G6 checklist generated with every code-side line linked to CI and every PO line naming its runbook and verify command | `G6-CHECKLIST.md` (generated by `scripts/prod/g6-checklist.mjs --ci-run 49122966898 --sha 478a75dfb7acd079b76eb5c557833a144fd5fc5a`) | generated |

## Flakes found and root-caused in this phase

| Test | Symptom | Root cause | Fix |
|---|---|---|---|
| pgTAP `clq9_outside_hours_overbooking` #68 (pre-existing, CLQ-9) | evidence run 3: `have: false,true / want: true,false`; passed on re-run | the file is one transaction, so both visits share `created_at` (`now()`); `order by created_at` was a tie | tie broken with `is_overbooked desc` (`00c0f3e1`); 5/5 passes |
| `tests/ops/alert-drill.spec.ts` | failed in full runs only (`precondition_firing`, `did_not_fire`) | earlier DB files leave lagged claims, dead letters, failed backup runs, divergence findings and a supplier GSTIN | the spec quiets each drilled rule's earlier rows and isolates the GSTIN (`b38405a6`, `2a9a1c19`, `b85c9814`); proven against hand-seeded adverse state |
| `tests/prod/readiness-local.spec.ts`, `api-v1-default-off.spec.ts` | failed after `tests/api/v1-voice-bot-db.spec.ts` | that spec leaves `api_v1_enabled` on by design | readiness sets and restores the production default; the layer-2 test asserts the column default (`b38405a6`) |
| CI e2e-shard 5/6 (run 49110042615) | `bind 0.0.0.0:54322: address already in use` on all three stack-start attempts | 54322 is inside the runner's ephemeral port range; a client socket (the image pull) can hold it | every job that starts a local stack reserves its ports first (`05edb882`) |
