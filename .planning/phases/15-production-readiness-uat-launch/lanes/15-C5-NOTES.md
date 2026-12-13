# 15-C5 lane notes: UAT kit, in-app help, release notes, roadmap errata, G6 checklist (15-06, D-10)

Branch `v2/phase-15-c5-uat-help`, lane stack `clinicospr3c5` (offset 700: API 127.0.0.1:55021, DB 55022). Synthetic data only.
Nothing here ran against a hosted project. C6 (legal pages) is not built (D2 pending (PO)); the AI kill switch is untouched (D4).

## What was done

| File | What |
|---|---|
| `supabase/migrations/000206_uat_help_support.sql` | Expand only. `platform_settings.support_email`, `support_phone`, `uat_feedback_url` (nullable; CHECKs: e-mail format, E.164 phone, feedback link `mailto:` or `https://` only, so no writer can store `javascript:`/`data:`/`http:`). `public.help_support()`: SECURITY DEFINER, `search_path ''`, STABLE, EXECUTE for `authenticated` only; answers exactly the three fields, and only to a caller with an active membership (else NULL). `platform.set_support_settings(patch, reason, actor)`: closed key list, actor rule (`private.platform_actor`: aal2 platform admin, or `p_actor` from the SQL editor), reason required, one `settings.support_update` audit row with before/after; EXECUTE authenticated + service_role like its 000188 siblings. A separate setter (not a new key in `platform.update_settings`) so 000188's function is not redefined (C1's 000205 may touch settings too). No `public.platform_*` wrapper: no portal screen sets it yet (SQL editor / bootstrap only). |
| `supabase/tests/database/uat_help_support.test.sql` | 26 assertions: reader shape and membership gate (owner, nurse, no-membership, suspended, anon), no direct `platform_settings` read, setter on both channels with audit rows, actor rule (aal1 admin, clinic owner naming an admin, anon refused), closed keys/types/formats, table CHECK for any writer, definer/search_path/grants. |
| `supabase/tests/database/{definer_functions,platform_rpcs}.test.sql`, `tests/authz/table-matrix.ts` (+ regenerated `authz_surfaces.test.sql`, `.planning/phases/05-.../AUTHZ-MATRIX.md` via `npm run authz:gen`) | Catalogue registrations required by the new functions (classification `exempt`/`neutral`, grantee list, PLATFORM_FUNCTIONS `adminAal2` + 8 generated caller cells). These are test catalogues, not the registry files C1 owns. |
| `app/(dashboard)/help/{page.tsx,loading.tsx,guides.ts,support-links.ts}` | `/help`: the member's quick guide(s) (owner+admin share one; CLQ-19 multi-role sees each, canonical order), the support e-mail/phone and the UAT feedback link from `help_support()`, parsed again before any value becomes an `href` (scheme allow-list; WhatsApp/https links open in a new tab with `rel="noopener noreferrer"`). `requireServiceContext()` + `withPageAuth`; no service-role client; no server action (inventory unchanged). Typed loosely (`SupabaseClient<any,...>`, as `features/session/queries.ts`) because `types/database.ts` is not regenerated in this lane. |
| `lib/nav/nav-for-role.ts`, `components/shell/nav-icon.tsx`, `tests/nav/nav-for-role.spec.ts` | "Help" `/help`, secondary for every role (last), permission `clinic:view` (every role holds it), lucide `CircleHelp`. Nav unit expectations updated per role. |
| `tests/e2e/help/help.spec.ts` | Per role: that role's guide only, the support e-mail/phone and feedback link written to `platform_settings`; the nav entry opens /help (sidebar, or the More sheet below 768 px); axe (0 serious/critical) and no horizontal scroll at 360/820/1280 (desktop-chrome). |
| `tests/help/support-links.spec.ts` | The link parser (javascript:, data:, http:, markup, spaces, over-length, extra keys, NULL never linked) and `guidesForRoles`. |
| `docs/runbooks/uat-campaign.sql` | psql script (PO only, production, own machine). Calls `platform.create_coupon` + `platform.generate_codes` (000192) in one transaction. Parameters as psql variables (`admin_user_id`, `free_until`, `valid_to`, `ai_preview`, `emails_file` or `clinic_count`, `csv_path`, optional `campaign_name`); every required one defaults to `REPLACE-ME` and is refused. Refuses: placeholder or `<...>` value, non-admin actor, non-ISO dates, `free_until` not 15-366 days ahead, `valid_to` not before it, `ai_preview` not on/off, relative/space/`..` CSV path, an existing CSV, a CSV inside a git checkout, a duplicate live `uat` campaign name, both/neither of emails/count, malformed/duplicate/over-50 e-mails. Codes go only to the CSV via `\o`; the terminal shows counts only; a CSV write failure stops before COMMIT. |
| `docs/runbooks/uat.md`, `docs/uat/{campaign-guide,tester-guide,invite-email,invite-whatsapp}.md` | Point at `uat-campaign.sql` (run line, refusals, counts-only verify); the broken `<coupon codes table>` query replaced by the real `billing_internal.coupon_redemptions` count; feedback channel = the Help page setting; tester guide uses the nav names (Team, Clinic, Plan & billing) and points to Help. |
| `docs/release-notes/v2.0.md` | "Known gaps" from evidence of 2026-12-13 (D2 and D4 PO-pending; GSTIN; MSG91 templates; RR-06/11/14; Free-tier PITR/log drain; Resend/X1; /api/v1/X2; risk register G5; items not yet evidenced). Support section points to /help. Rollback plan (Vercel instant rollback; forward-fix via production-migrate; restore latest FT-02 dump after an on-demand dump; pause `uat` campaign; kill switch; comms). |
| `docs/v2/V2_MASTER_ROADMAP.md` | §17.1 only: X1 (SES line → "Resend production domain (DKIM/SPF/DMARC) …", SES moves to V2-16) and X2 (ADR-0005 line → "off by default; on only per clinic; scoped keys; vendor DPA done"), each marked "(erratum 2026-12-13, X1/X2: replaces "…"; source VERIFICATION_LOG C-1 / PO-16 update)". Nothing else changed. |
| `scripts/prod/g6-checklist.mjs` + `tests/ops/g6-checklist.spec.ts` | Rewritten: kinds code / po / legal ("D2 pending (PO)") / conditional (Vertex: "N/A unless scribe on", not a blocker; `--scribe-on`) / decision; X1/X2 lines mapped (old SES wording still maps); `/api/v1` vendor DPA conditional on `--api-v1-on`. Output: Totals, **"PO actions, in order"** (NEXT-PHASES-PLAN §3 order, each with runbook + verify command, status), "Code-proved lines" (CI link), "N/A lines" (reason), "Every line". A code line with an open PO part reads "proved (CI); PO part pending" and counts as open. `--readiness <json>` consumes C1's checker output (format below). `--repo` or derived from `GITHUB_REPOSITORY`/origin for the CI link. |

## Readiness input format (for C1 / the lead)

`--readiness <file.json>`: an array, or `{ "checks": [...] }`, of `{ "line": "<g6 rule id>", "status": "pass"|"fail"|"warn"|"skip", "evidence": "<= 200 chars, no secrets/e-mails>" }`.
Rule ids (from `RULES` in the script): `secret-rotation, supabase-prod, frontend, ft02, migrations, scheduler, observability, restore, email, razorpay-live, mandate-live, admin, msg91, incident, uat-campaign, release-docs, …`.
pass → that line's PO action "done (readiness)"; fail → "FAILING (readiness)" (blocker); warn/skip shown only; unknown ids listed under "Readiness entries not mapped". C1's checker was not written when this lane ran, so if its machine mode uses other ids the lead maps them (or C1 emits these ids).

## Decisions

- D-C5-1: 000206 is needed after all (plan said "only if the runbook needs a helper RPC"): D-10 puts the feedback link in `platform_settings`, which had no such column. Campaign SQL itself needs no helper (uses 000192 RPCs).
- D-C5-2: reader requires an active membership (narrowest path for "signed-in clinic users"); it is level-neutral so a locked clinic's staff could still read it (the page itself follows the dashboard's access redirect).
- D-C5-3: `uat-campaign.sql` is psql-only (meta-commands for the local CSV and refusals); the Supabase SQL editor cannot keep codes off screen.
- D-C5-4: `ai_preview` is an explicit on/off parameter rather than always granting the 1,500-draft preview (D4 open); the kill switch governs either way.
- D-C5-5: the "AI shown as Coming soon" line stays code-proved (the labels are shown whatever D4 is); only the Vertex line is conditional. Its verify text notes that the preview duration/opt-in parts apply only if the scribe is on.

## Tests (counts copied from tool output)

- pgTAP `uat_help_support.test.sql`: `Files=1, Tests=26 … Result: PASS`.
- pgTAP after registrations: `definer_functions` Tests=112 PASS; `platform_rpcs` Tests=80 PASS; `authz_surfaces` Tests=578 PASS; `platform_config_rpcs` Tests=41 PASS.
- vitest: `tests/help/support-links.spec.ts (14 tests)`; `tests/ops/g6-checklist.spec.ts (13 tests) … Tests 13 passed (13)`; with nav: `Test Files 3 passed (3) Tests 58 passed (58)`.
- vitest affected set (`CLINICOS_LANE_PORT_OFFSET=700 npx vitest run tests/authz tests/nav tests/help tests/ops/g6-checklist.spec.ts tests/ci/ci-parallel-literals.spec.ts tests/ci/schema-snapshot.spec.ts tests/api/readiness-probe-db.spec.ts tests/api/health-probes.spec.ts tests/security/guard-routes.spec.ts tests/security/guard-actions.spec.ts tests/security/guard-canary.spec.ts`):
  `Test Files 1 failed | 14 passed (15)`, `Tests 1 failed | 1310 passed (1311)`. Guard specs green: `guard-actions (1071 tests)`, `guard-routes (64 tests)`, `guard-canary (6 tests)`.
  The one failure is the registry, expected and owned by C1/lead: `readiness-probe-db.spec.ts > EXPECTED_MIGRATION is the newest migration file (bump it with every new migration)` (000206 is newer than `expected-migration.ts`).
- e2e (`CLINICOS_LANE_PORT_OFFSET=700 npm run e2e:build` → `output scan clean (2961 files)`, route `ƒ /help`; then
  `npx playwright test tests/e2e/help tests/e2e/shell/nav-per-role.spec.ts --project=desktop-chrome --project=pixel-7 --project=iphone-15 --retries=0`):
  `Running 68 tests using 1 worker … 20 skipped, 48 passed (2.6m)`, exit 0 (desktop-chrome 30, pixel-7 30, setup 8; iphone-15 runs @golden only,
  so none of these). Skips: the axe test and nav-per-role are desktop-only by design.
- `npm run typecheck` clean; `npx eslint` on every changed file: 0 errors (1 pre-existing warning in `tests/authz/table-matrix.ts:468`);
  `node scripts/ci/assert-no-doc-grep-tests.mjs`: `doc-grep: PASS (858 test files scanned; none reads docs/)`.

## Fails-without records (guard removed, test run, restored)

1. Dropped `platform_settings_uat_feedback_url_check` on the lane DB → `uat_help_support.test.sql`: `Failed test 21: "a javascript: feedback link is refused"`, 22, 23, 24, 25 → `Failed tests: 21-25 Result: FAIL`. Re-added → `Result: PASS`.
2. Replaced `public.help_support()` with a version without the active-membership check → `Failed test 6: "a signed-in user with no clinic membership gets NULL"`, `Failed test 7: "a suspended member (no active membership) gets NULL"` → `Result: FAIL`. Restored from the migration text → `Result: PASS`.
3. `support-links.ts`: feedback branch accepted any value (`else if (url)`) → 8 failures, e.g. `× supportLinks > never links the feedback value "javascript:alert(1)"`; restored → all pass.
4. `g6-checklist.mjs`: the Vertex rule as plain `po` instead of conditional → `Tests 4 failed | 9 passed (13)` (e.g. "the CI link names the run; Totals add up …", "--scribe-on makes the Vertex line and its PO action required"); restored → `Tests 13 passed (13)`.

## `uat-campaign.sql` proof on the local stack (synthetic placeholders; no code committed or printed)

Local admin `15060000-0000-4000-8000-0000000000aa` (synthetic, lane DB only); script copied into the DB container and run with its psql 17.
Dates: `free_until` = today+60 d, `valid_to` = today+30 d. Output (terminal, verbatim lines):

- no variables → `ERROR:  uat-campaign refused: placeholder_unchanged (...)`, `exit=3`
- `csv_path='<path>'` → `placeholder_unchanged`, exit 3
- unknown admin → `admin_user_id_not_an_active_platform_admin`, exit 3
- `free_until=2027-03-01` → `dates_need_iso8601_with_offset`, exit 3
- dates swapped → `valid_to_must_be_in_the_future_and_before_free_until`, exit 3
- `ai_preview=maybe` → `ai_preview_must_be_on_or_off`, exit 3
- `csv_path=uat.csv` → `csv_path_must_be_an_absolute_path_ending_in_csv_without_spaces`, exit 3
- neither / both of emails_file and clinic_count → `give exactly one of emails_file or clinic_count`, exit 3
- missing emails file → `emails_file_empty_or_unreadable`, exit 3
- `coupons before success: 0`; `clinic_count=3` → table `status active | codes_written_to_csv 3 | codes_in_database 3 | bound_to_an_email 0 | free_until 2027-02-11 04:30:00+00`, `exit=0`; CSV 4 lines (header `code,assigned_email` + 3), 3 rows match `^UAT.-....-....-...,$`
- same run again → `csv_path_exists (never overwrite an earlier code file)`, exit 3; new path, same name → `campaign_exists (...)`, exit 3
- `emails_file` (2 synthetic `owner1/2@example.test`), `ai_preview=on`, new name → `codes_written_to_csv 2 | codes_in_database 2 | bound_to_an_email 2`, exit 0
- `csv_path=/nonexistent-dir/d.csv` → `error: /nonexistent-dir/d.csv: No such file or directory`, `exit=3`, and the campaign `UAT unwritable` does not exist afterwards (rolled back)
- coupons after: `UAT pilot:uat:active:false`, `UAT pilot emails:uat:active:true`; audit rows `coupon.created:sql:false` / `coupon.codes_generated:sql:false` (false = no code-shaped string in the payload)
- code-shaped strings in the captured terminal log: `0`. The container files were deleted after the run.
- The git-checkout guard's shell snippet (no git in the DB container) proved on the host: a path under the worktree → `true` (refused), a scratch path → `false`.

## Open items

- `types/database.ts`, schema snapshot, `app/api/ready/expected-migration.ts` and the pgTAP floor are NOT updated (C1 / lead). Until the lead
  regenerates after merge, `tests/api/readiness-probe-db.spec.ts` ("EXPECTED_MIGRATION is the newest migration file") fails, and the pgTAP
  floor/required-file list lacks the new file (+26). `tests/ci/schema-snapshot.spec.ts` passed on the lane stack.
- The help page reads `help_support` through a loosely typed client; after the regeneration it can use the typed client (optional).

## Handoffs to lead

1. Registries after merge: regenerate `types/database.ts`, `scripts/drift/schema-snapshot.txt`, `app/api/ready/expected-migration.ts` (head 000206), pgTAP floor/required files (add `uat_help_support.test.sql`, +26 tests; `authz_surfaces` 570 → 578 plan).
2. `docs/runbooks/production-bootstrap.sql` (C1's file): add, with the same placeholder-refusal style as the rest of that file:
   ```sql
   -- 15-06 (D-10): the support contact and the UAT feedback link shown on /help (mailto: or https:// only; E.164 phone).
   select platform.set_support_settings(
     jsonb_build_object('support_email', :'support_email', 'support_phone', :'support_phone', 'uat_feedback_url', :'uat_feedback_url'),
     'G6 bootstrap: support contact and UAT feedback link',
     p_actor => :'admin_user_id'::uuid);
   ```
   (`support_email`, `support_phone`, `uat_feedback_url` as new psql variables defaulting to `REPLACE-ME`; a value may be SQL `null` to leave a field unset.)
3. Merge-conflict watch: `definer_functions.test.sql`, `platform_rpcs.test.sql`, `tests/authz/table-matrix.ts` (+ regenerated `authz_surfaces.test.sql`, `AUTHZ-MATRIX.md`) gain one entry each here; if C1's 000205 adds functions, merge both entries and re-run `npm run authz:gen`.
4. `docs/runbooks/razorpay-live.md:94` (C2) still says the `uat-campaign.sql` is "in the 15-06 code part"; it now exists at `docs/runbooks/uat-campaign.sql`.
5. `.planning/PO-ACTIONS.md` (lead): add the two PO actions below.
6. G6 at close: `node scripts/prod/g6-checklist.mjs --ci-run <id> --sha <sha> [--readiness <c1.json>] [--verified <po.json>] --out .planning/phases/15-production-readiness-uat-launch/G6-CHECKLIST.md`.

## PO actions created or changed by this lane

| Action | Runbook | Verify |
|---|---|---|
| Set the support e-mail, phone and UAT feedback link (once, production) | `docs/runbooks/production-bootstrap.sql` (call above; C1 adds it) | open `/help` as any clinic user: the three values show; one `settings.support_update` row in `platform_audit_log` |
| Run the UAT campaign (exit date SUB-D11, clinic e-mails, `ai_preview` per D4) | `docs/runbooks/uat.md` §2, `docs/runbooks/uat-campaign.sql` | the script's counts table: `codes_written_to_csv` = `codes_in_database` = number of clinics; delete the CSV after the invites |
