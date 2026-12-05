# V2-13c Platform admin & tenant data lifecycle: execution notes

Executor: Claude (Opus), CTO delegate (PO deadline 6 Dec 2026). Branch `v2/phase-13c-platform-admin` off
`origin/v2/phase-13b-saas-subscriptions` a9f17968 (orchestrator instruction); feature/v2 is merged in (merge, not rebase) once
#43 lands. Lane stack `clinicos13c`, `CLINICOS_LANE_PORT_OFFSET=5000` (api 59321, db 59322), config.toml patched locally with
`git update-index --skip-worktree`. Counts below are copied from tool output.

## Migration numbers

Provisional 000300-000304 during the build; after #43 merged (feature/v2's highest 000186), renumbered in plan order: 000187 platform_portal
(13C-01), 000188 platform_config_rpcs (13C-02), 000189 tenant_export (13C-03), 000190 tenant_archive_purge (13C-04), 000191
review_fixes_13c (13C-06a). The functions they re-create start from the latest feature/v2 definitions (checked on the lane after the merge).
13C-05 (follow-up PR after 13b-ii #48 merged at 000194): 000195 platform_coupon_reads.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| E-1 | The portal calls `platform.*` through caller-bound `public.platform_<name>` entries (SECURITY INVOKER, EXECUTE for authenticated only), not by exposing the `platform` schema in the Data API. | 000080/05-RESEARCH keep `platform` out of `[api] schemas` (a hosted setting the PO would have to change); an INVOKER entry runs as the same JWT session, so the actor rule inside still sees a JWT caller and requires the admin row + aal2. pgTAP proves every entry is INVOKER/authenticated-only. |
| E-2 | `platform.whoami()` is the one platform function without the actor rule. | The layout must tell an aal1 admin (MFA page) from a non-admin (404); it answers only the caller's own facts and writes nothing. |
| E-3 | `tenant_list` and `tenant_detail` are audited (`tenant.list`, `tenant.detail`). | Both reveal owner contact data (plan shared rules). |
| E-4 | D-15 by column privilege: `authenticated` loses SELECT on `subscription_events.actor_id` (other columns kept); `tenant_entitlement_overrides` already had no `authenticated` grant. | No owner screen reads either column; nothing to relabel today. |
| E-5 | Portal routes: `app/(platform)/platform/layout.tsx` (admin or 404, noindex, 30-min idle sign-out) and the inner route group `(portal)/layout.tsx` (aal2 + two verified factors, else `/platform/mfa`). | The MFA page must sit under the admin check but outside the two-factor check. |
| E-6 | ESLint gate as a custom rule `clinicos/no-platform-import` (static, re-export, `import()`, `require()`, alias and relative paths), off for tooling. | A `no-restricted-imports` zone would be replaced by the later ADR-0005 zones for the same files (flat-config override); a separate rule cannot be. |
| E-7 | New guard-manifest kind `{ platform: reason }` with its own leg: every clinic role, a user without a clinic and the outsider are refused with no data access but the `platform_whoami` check. | The existing kinds assume a clinic membership or none at all. |
| E-8 | The platform admin's first-factor enrolment reuses the clinic gate `requireRecentAuth("account.mfa_enrol", "sensitive")` (password within 10 minutes) without joining the clinic sensitive/recent-auth lists. | Those lists' specs seed clinic members; the e2e enrols with a fresh password. A second factor needs the aal2 session (GoTrue). |
| E-9 | `set_plan_entitlement` refuses `ai.*` on a non-trial, non-AI plan and `core.*` off (ENTITLEMENT_CHANGE_REFUSED). | PO-21: AI reaches a paying clinic only through an AI product or a per-clinic override. |
| E-10 | `update_settings` keys: lock window, purge horizon, buffer, public signup, supplier GSTIN/state/legal name, SAC. `offer_coupons_enabled` and `billing_whatsapp_enabled` are not columns yet (13b-ii / WhatsApp off, 13B E-33); grace defaults are per plan (`set_plan_terms`). | Closed list over what exists. |
| E-11 | `reset_member_mfa_record` refuses a platform admin's factors and a user without a clinic membership. | The break-glass runbook is the only path for admins (no admin resets another). |
| E-12 | Export parts: `data.zip` (+ `data-NN.zip` when the tables need more than one 25 s step) and `files-NN.zip` per 100 files; the bucket accepts `application/zip` only. | Spike: 200 × 1 MB files gave ~220 MB RSS growth (budget 256 MB) even with a streamed upload; 100 files gave 120 MB. |
| E-13 | Export download gate reuses `requireRecentAuth("dpdp.export", "most-sensitive")` in the route and in a pre-check action that opens the re-auth dialog. | Same rule and level as the DPDP export; the clinic recent-auth list's spec cases are patient-route specific. |
| E-14 | Export tables come from information_schema (every `public` base table with `tenant_id`) minus a reviewed exclusion list (export bookkeeping, CliniQ's own subscription/override/event rows, counters and caches); any column matching secret/hash/token/password is dropped. A test fails when an exclusion names a table that no longer has `tenant_id`. | A new tenant table is exported automatically; secrets never leave. |
| E-15 | The export job is tenant-less (`payload.export_id`). | `claim_jobs` cancels a locked clinic's jobs (R-27); an expired/archived clinic must still export. |

| E-16 | Archive and purge run as two V2-13 retention rules (`tenant_archive`, `tenant_purge`) through `private.retention_execute` (FF-3 of V2-13). Both are seeded dry_run: nothing irreversible runs until the PO approves each rule once (`platform.approve_retention_rule`), and every purge batch still needs its own typed approval. | One entry point for every irreversible delete; the retention token opens the audit/seal triggers. |
| E-17 | The nine clinical delete guards (sealed visits, prescriptions, notes, diagnoses, follow-ups, invoice items, prescription items, visit revisions, patient documents) also allow a DELETE when `private.retention_active()`; bodies re-created from the latest definitions with only that first statement added. | D-4 keeps the clinic's `tenants` row (tombstone), so the guards' "clinic row gone" exception never applies; the token is only obtainable inside an approved rule's executor. |
| E-18 | Purge scope: every base table with `tenant_id` in public/ops/private/billing_internal (information_schema), minus the survivors: tenant_subscriptions, subscription_events, saas_payments, saas_invoices, deletion_certificates, tenant_deletion_requests, ops.storage_deletions, ops.backup_requests, the owner trial ledger, the provider-cancel queue, clinic_versions (counters re-created by the tombstone's own statement triggers). Rows are deleted at most p_batch per table per pass, FK violations retried on later passes. | Resumable and idempotent; a new tenant table is purged automatically. |
| E-19 | D-5 backups: `ops.backup_requests` (archive per clinic, purge per batch); the job's fake reporter marks requests ok only in development/test/e2e/ci (APP_ENV); staging/production need the AWS task to report (PO action). | Irreversible steps never run without a fresh dump outside local tiers. |
| E-20 | T12 deletion request: access ends at once (status expired, comp cleared), provider subscription queued in `billing_internal.subscriptions_to_cancel`, archive due at once, purge eligible after 7 days; notices are not required for a T12 batch (the owner asked). | SUB §6.3 T12 "as T11, compressed". |
| E-21 | Login and the platform step-up try the code against every verified TOTP factor. | Platform admins have two factors; GoTrue lists them in no fixed order (found by the 13C-02 UI executor). |
| E-23 | 13C-05 Refund: the admin enters an authenticator code on every refund (a fresh TOTP step-up in the action, D-11 reauth limits per session and user, `auth.reauthenticated`), and the database repeats it: `platform.refund_payment_once` calls `private.assert_recent_auth('sensitive')` for a ui caller. Not added to `RECENT_AUTH_ACTIONS`: the platform session is always aal2 and the code is asked per refund, which is stricter than the 10-minute window. | Plan said `requireRecentAuth`; both reviews asked for DB enforcement (M1). |
| E-24 | 13C-05: refunds go through `platform.refund_payment_once(tenant, payment, …, request id)`: one refund per dialog opening (a retried submit answers the first result; the same id with other terms, another payment or another admin is refused); the payment must belong to the page's clinic. | Double-click / lost-response safety (T-13C-06). |
| E-25 | 13C-05: generated codes are shown once (the action's answer) with a CSV made in the browser (formula cells neutralised); `coupon_list` / `coupon_detail` return counts only, capped at 500 campaigns / 500 redemptions with the total; `coupon_detail` is audited (`coupon.detail`). The Refund buttons sit under the payments table, not in it (a wide table's last column was off screen at 360 px on Pixel 7). | SUB §14.3; reviews m3/m4. |
| E-26 | CTO decision (2026-12-05, PR #52): the CI e2e job's budget is raised from `timeout-minutes: 125` / `--global-timeout=6300000` to 150 / 8400000. feature/v2's own PR lane took 1.7 h of the 1.75 h budget (run 47308693394), so any retry or slow runner timed out (run 47311003977: 61 did not run). Nothing else in CI changed. The lane split is still pending (PO decision 3.6). | CTO |
| E-27 | Root cause of the pixel-7 retry in CI 47328629937 (`billing/corrections` "the owner voids a paid ₹650 bill", PR #52): a correction made in the invoice sheet opened from Today never asked Today to refresh, so the row waited for the Realtime billing signal (trace: void POST 12:44:13.485, no board read in the next 5 s on a loaded runner). The checkout drawer already refreshes Today on success (`live.refreshNow`); the sheet now takes `onCorrected`, and Today re-reads its board (`live.refreshNow`) when the sheet closes after a correction. Refreshing at the moment of the save instead added a second board read inside the save (CI 47471681989 `save.O.refund` budget: 6 calls > 5), so the read waits for the close, when Today is visible again. Realtime still updates the other screens. Proof: pixel-7 `--repeat-each=10 --retries=0`: 38 passed; the void case with the Realtime socket blocked (`routeWebSocket`, throwaway copy) `--repeat-each=3`: passed (before the fix only the 12 s heartbeat could refresh it, past the 5 s wait). | Pre-existing product gap (10-06), not 13C-05 code. |
| E-22 | The deletion certificate keeps the owner's address (captured at the dry run) only until the "Data permanently deleted" notice is sent, then clears it. | Memberships are gone after the purge; no PII kept beyond the notice. |

## Forward-fix items

| # | Item | Owner |
|---|---|---|
| FF-1 | Separate rate limit for the portal (SUB §9.2 "separate rate limit"); today the app-wide limits apply. | V2-14 |
| FF-2 | Purge progress tracking: alert after N lifecycle runs with no rows deleted for a running batch (iso M-5). | V2-14 |
| FF-3 | Remaining plan tests: archive exactly at day 30 (p_now), multi-part data and >100-file exports, EXPORT_TOO_LARGE end to end, "export ready" email notice (iso M-3/M-7). | V2-14 |
| FF-4 | Export keyset paging in one pass, file parts capped by bytes with streamed downloads, stored entries without a data descriptor; portal copy into messages, tenant list paging, per-member factor flag, portal error boundary (iso L-2..L-10). | V2-14 |
| FF-5 | D-14: admin step-up before a member MFA reset and a notice to the member (adv L5); server-side idle also in the actor rule for direct RPC calls (adv M3 remainder: a refreshed JWT can still call public.platform_* directly for 7 days). | V2-14 |
| FF-7 | Done (branch `v2/fix-ios-retries`): two iphone-15 tests passed only on retry in CI 46646846619 (docs PR #49). (a) `pwa/11-refresh-outage-and-pin` 429 case, control step: after the access token was expired with a definitive refresh refusal, the open /patients page's own background work (a Server Action, the status check) sent the page to /login while the test's `goto("/patients")` was redirecting there too; WebKit reports the overlap as "interrupted by another navigation to /login". Both paths are the expected sign-out: the spec now accepts only that interruption, then waits for /login. (b) `reference/diagnoses-local` offline case: the consult `goto` was issued during Today's post-sign-in burst (router refresh, RSC prefetches, chunk loads, all through the fixture's request interception); WebKit sent nothing more to the app for 30 s (the CI server log shows no request between 14:14:12.9 and 14:14:46) and the navigation never committed. The spec now waits for Today's network to go idle before opening the consult. Proof: both specs `--repeat-each=10 --retries=0` on iphone-15: 58 passed. | done |
| FF-8 | 13C-05 review leftovers: register `private.platform_refund_requests` in the retention registry; paginate `coupon_list` / redemptions past 500; de-duplicate assigned emails at generation. | V2-14 |
| FF-9 | 13b-ii FF-17 (done in 13C-05): the owner's Plan & billing lists the clinic's refunds (amount, status, speed, credit note) beside the invoices (`public.my_saas_refunds`, owner/admin, newest 24); the admin Refund action is on the clinic page. | done |
| FF-10 | 13b-ii FF-18 (not small; moved): revoking a percent/amount redemption should delete the Razorpay offer on the subscription. It needs a provider call in a billing job (idempotent, with a failure path and the mismatch alert), so it is not a portal change. The runbook step (remove it in the Dashboard) stays. | V2-14 |
| FF-11 | 13b-ii FF-20 (not small; moved): a capped vanity code can be held by abandoned checkout reservations for up to 60 min each. A shorter hold or a per-owner reservation limit changes 13b-ii `coupon_reserve` and its checkout tests. | V2-14 |
| FF-12 | CI 47311003977 (PR #52, head 82952edc): `live/convergence` "delivered" (desktop-chrome) passed only on retry, and the PR lane hit the 6300 s suite timeout (61 did not run; feature/v2's own run 47308693394 took 1.7 h of the 1.75 h budget). Trace: the probe change reached A through Realtime (board read 10:30:02.8), no channel rejoin after the visibility toggle, B's check-in committed (status waiting 10:30:04.4), and no board read reached A within the 2 s budget: the broadcast was late or lost on a loaded runner. Not caused by 13C-05 (no live or Today code touched). Needs Realtime server timing to root-cause; the suite budget needs raising or splitting. | V2-14 |
| FF-6 | guard-actions leg 3b `markNoShow` positive control answered NO_SHOW_TOO_EARLY once on the lane (V2-08 seed; not touched here); CI judges, root-cause if it recurs. | watch |

## Fails-without proofs

- 13C-01 (High, aal1 admin access): `evidence/fails-without-13C-01-aal1.txt` (pgTAP test 12 red with the aal2 clause removed; restored, PASS).
- 13C-03 (High, export without re-auth): `evidence/fails-without-13C-03-export-reauth.txt` (e2e: a stale device got 302 instead of 403).
- 13C-04 (Critical, purge without approval): `evidence/fails-without-13C-04-purge-approval.txt` (pgTAP: the dry-run-only batch was purged).

## 13C-02 UI (subagent) and the 13b merge

- 12 platform actions (guard kind `platform`, LEG3 exemptions naming their success-path specs), ADR-0005 A6 zone (only features/platform/actions.ts
  imports features/platform/system; Auth admin `deleteFactor` for exactly the factor ids the audited RPC returned). e2e tenant-actions and
  plans-prices: 11 passed twice in a row (0 retries). Accepted Low: the Plans page edits entitlements, trial and grace per plan; no per-plan buffer.
- Merged `origin/v2/phase-13b-saas-subscriptions` (feature/v2 with V2-11 and V2-13; 13b migrations 000180-000186) at 931e6236; conflicts:
  job registry, platform_rpcs catalogue, db types (regenerated).

## 13C-06a review fix round (one round)

Reviews on 817ca2e3: isolated (Opus) 3 High, 8 Medium, 11 Low/Info; adversarial (Opus) 4 High, 5 Medium, 5 Low, 2 Info. Migration
000191_review_fixes_13c (functions re-created from their 000188-000190 bodies) plus app and test changes, commit 0d22b251 and follow-ups.

| Finding | Fix | Test |
|---|---|---|
| adv H1: `tenants/<id>/` lab files missed by export, purge, certificate, detail | both prefixes everywhere; export path handling | tenant_archive_purge (2 objects), tenant-export-db (lab in files part), tenant-purge-db |
| adv H2: purge aborted on a discounted invoice (re-total CHECK) | invoice re-total skipped under the retention token | tenant-purge-db (discounted bill purged) |
| adv H3 / iso H-2: re-purchase between approval and purge still purged | each clinic re-checked under its lock before every step; dropped, audited; a batch whose last clinic came back is cancelled; running batches cancellable | tenant_archive_purge (clinic E) |
| adv H4: storage.delete rejected tenant-exports rows | enum widened | purge + export expiry queue rows |
| iso H-1 / adv M1, M5: exports never expired; quota | lifecycle `prepare` retires expired/failed/abandoned exports and queues their parts; a new request retires the clinic's ready ones | tenant_archive_purge (expiry) |
| iso H-3 / adv Info: stale deletion request | cleared when the clinic is active/trialing again (trigger); owner withdrawal during the cooling-off | catalogue + e2e path |
| iso M-1 / adv M2: owner email kept in purge_batches | stripped per clinic when finished, all on cancel | tenant_archive_purge |
| iso M-2: clinic profile missing from export | `tenants.csv/json` (purged_at excluded) | tenant-export-db |
| iso L-1 / adv L3: over-broad column regex | explicit secret list + reviewed list; test fails on an unreviewed look-alike | tenant-export-db |
| iso M-3: no auto refresh while preparing | panel refreshes every 15 s while preparing; "available until" | - |
| iso M-4: failed purge backup stuck | `prepare` asks again; page shows the status | - |
| iso M-6: no way out of the MFA page | sign-out + "Sign in again" link | e2e access |
| adv M3: idle only in the browser | `platform.touch_session` (server-side 30-minute rule, never refreshed once idle) | platform_portal (4) |
| adv M4: second factor without re-auth | every enrolment needs recent auth | e2e access |
| adv L1: p_now unbounded | now() ± 1 day | - |
| adv L4: lint bypasses | `@/` resolved to the root; template `import()` | platform-boundary-lint fixtures |
| e2e on phones (found running the matrix) | scrollable tables focusable (axe scrollable-region-focusable); sign-in helper waits for the last redirect | platform e2e 20 passed on 3 devices |

Accepted / deferred (with reason): iso M-5 (stalled purge alert) FF-2; iso M-7 remaining plan tests (archive exactly at day 30, multi-part data, >100 files,
EXPORT_TOO_LARGE in e2e) FF-3; iso M-8 the UI dry run takes every due clinic in the shared e2e DB (spec cleans up the batch's clinics; documented);
iso L-2 (OFFSET paging without a snapshot), L-3 (file parts by count, objects buffered whole; spike within budget at 100 files), L-4 (stored entries
with a data descriptor: unzip/Info-ZIP read them), L-5..L-10 (copy in messages, list paging, per-member factor flag, portal error boundary) FF-4;
adv L2 (members' Auth accounts outlive the purge: they are not clinic data; a user with no clinic sees the neutral page) recorded for V2-14;
adv L5 (D-14 without step-up or member notice) FF-5; adv Info (factor loop doubles a guess per attempt: GoTrue's MFA rate limit applies) accepted.
iso L-11: 13C-05 (coupons, refunds) waits for 13b-ii (orchestrator instruction): follow-up PR.

## Runs (lane clinicos13c, 0 retries)

- pgTAP `supabase/tests/database`: Files=119, Tests=13384, PASS (FLOOR 13384); after 13C-06a: Tests=13396, PASS (FLOOR 13396).
- e2e desktop-chrome tests/e2e/platform + tests/e2e/billing/export.spec.ts: 13 passed (2.8m); after 13C-06a: tests/e2e/platform on desktop-chrome, pixel-7, iphone-15: 20 passed (6.8m); platform + billing on the 3 devices earlier: 42 passed besides the 6 phone failures fixed.
- Export spike (`scripts/perf/export-spike.ts --local`, 15,000 patient rows, 200 × 1 MB files): every step < 50 s and < 256 MB RSS growth
  (`evidence/export-spike.json`).
