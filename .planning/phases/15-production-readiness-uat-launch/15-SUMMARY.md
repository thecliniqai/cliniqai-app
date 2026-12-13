# V2-15 Production readiness and UAT launch: summary

**Outcome:**
- Production is tooling, not a project: an approval-gated, dispatch-only `production-migrate` workflow (two `production`
  Environment approvals, plan bound to apply, the pre-migrate dump never skipped and its digest recorded); a production-tier env
  schema; a readiness checker (`--local`, `--print`, `--pasted`); a bootstrap SQL that refuses placeholders. Nothing touched a hosted
  system; no real secret was used.
- Migration 000205 marks a database `production` (one-way) and refuses test-looking plan ids there; 000206 adds the `/help` support
  contact and UAT feedback link.
- Provider checks for the PO: webhook delivery and Resend e-mail verifiers that refuse secret-shaped pastes; `/api/ready` reports the
  Razorpay key mode and is rate-limited; an alert drill (`--local` / `--print`); Realtime sizing.
- Production backups as a CloudFormation template (S3 `ap-south-1`, Object Lock, PutObject-only writers, CodeBuild twice daily plus
  on-demand `ops.backup_requests`, pins baked in at render). The local restore drill passed and found two real restore defects
  (default privileges, `realtime` policies), both fixed.
- Performance gates: k6 at the PO-13 scale (nightly), LHCI blocking on Today and the consult, route JS blocking at measured ceilings.
- UAT kit: `/help` for every role, `uat-campaign.sql`, release notes with known gaps, roadmap §17.1 errata X1 (Resend) and X2
  (`/api/v1` off by default), and a G6 checklist generator that lists PO actions separately.
- One fresh-context adversarial review (0 Critical, 0 High, 3 Medium, 6 Low): all nine fixed in one round.

**Status:** PR #63 open, stacked on #62 (must merge after it). Code/docs gate: PO. G6: the PO's go/no-go after PO-ACTIONS §6.
Not built: public legal pages (D2 pending). AI scribe kill switch unchanged (D4 pending). Numbers: `15-VERIFICATION.md`.

## What shipped

| Plan | Lane | What |
|---|---|---|
| 15-01 env, migrate, bootstrap | C1 | `lib/env.ts` production rules; `scripts/prod/check-readiness.mjs` + `checks/*`; `scripts/prod/migrate.mjs`; `.github/workflows/production-migrate.yml`; 3 `workflow-policy` rules; `docs/runbooks/{production-setup.md,production-bootstrap.sql,production-migrate.md}`; 000205 |
| 15-02 / 15-03 provider checks, ops | C2 | `scripts/prod/{verify-webhook-delivery,verify-email,realtime-sizing,paste-guard}.mjs`; `scripts/ops/alert-drill.mjs`; `/api/ready` key mode + limiter; runbook names filled (razorpay-live, uat-slip, email, alerts, uptime) |
| 15-04 backups, restore drill | C3 | `ops/backup/production/*` (template, wrapper, request SQL); `backup.sh` session token and checksum mode; `scripts/ops/restore-drill.mjs`; `ops/restore-drill/run.sh` privilege reset; one backup runbook (`docs/ops/backup-restore.md`); nightly `restore-drill` job |
| 15-05 perf | C4 | `scripts/ci/install-k6.sh` (k6 v1.8.3, pinned), `perf/k6/*`, `scripts/perf/k6-{world,run}`; LHCI matrix and budgets; route-JS budgets + `--propose`; nightly `k6`; `docs/runbooks/performance.md` |
| 15-06 UAT kit, help, G6 | C5 | `app/(dashboard)/help/**` + nav; 000206; `docs/runbooks/uat-campaign.sql`; `docs/uat/*`; release notes; roadmap errata X1/X2; `scripts/prod/g6-checklist.mjs` |
| close | lead | integration (registries, route budgets, nightly wiring, bootstrap support settings), review and fix round, order-independent specs, flake root causes, CI port reservation, evidence, PO-ACTIONS §6, `G6-CHECKLIST.md` |

## Migrations

| Migration | One line |
|---|---|
| 000205 `production_guards` | `platform_settings.environment` (`local`/`staging`/`production`, one-way to production), `private.provider_plan_id_looks_test`, guard triggers on `plan_prices`, `platform.set_environment` (aal2, audited). |
| 000206 `uat_help_support` | `support_email`, `support_phone`, `uat_feedback_url` with shape checks; `public.help_support()` (active members only); `platform.set_support_settings` (aal2, audited). |

## Decisions and deviations

- The bootstrap makes one direct `platform_admins` insert (no RPC can create the first admin); it refuses a second active admin (R-6).
- Agents may not run `supabase db push`: the local rehearsal uses `migration list/up --local`; the PO's first dispatch is the first real
  `db push` through the workflow.
- Razorpay test and live plan ids share one shape; the database catches fixtures and placeholders only. The env schema refuses
  `rzp_test_` keys in production, the checker reads the key mode, and the runbook fetches the plan with the live key.
- Backups: SSE-S3 (age is the confidentiality boundary), one CodeBuild project (inline size limit), no GitHub OIDC evidence role.
- LHCI TBT margin x 1.25 (C4-10): Today's TBT medians spread 822-2269 ms across baselines.

## Open items (PO)

`.planning/PO-ACTIONS.md` §6 (ordered G6 list) and §6b: staging `ops.backup_requests` not handled (recommendation, not decided);
the pre-migrate dump on a GitHub-hosted runner vs FT-02/R-30 (recommendation, not decided); a `platform.*` cancel-subscription RPC
(V2-16 candidate). Also: the two gitleaks fingerprints for `.gitleaksignore` (synthetic test literals, `15-VERIFICATION.md`);
approve the route-JS and LHCI budgets; `ops/restore-drill/run.sh` end to end is first proven by the nightly `backup-roundtrip`
self-test (its drill stack needs ports outside the agent lane range); S-1 (`/api/ready` limiter keyed on `x-forwarded-for`,
pre-existing) to confirm on Vercel.
