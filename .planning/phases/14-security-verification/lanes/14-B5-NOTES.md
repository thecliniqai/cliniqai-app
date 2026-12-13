# Lane B5 notes: 14-03 auth verification + triage doc

PR-2 (V2-14 close), lane B5, branch `v2/phase-14-close-b5`, base `e0fea416`. Verification-only lane: runs and records the
14-03 auth items, adds missing tests as `tests/auth/verify-*.spec.ts`, writes the 14-03 rows of `14-TRIAGE.md`
(SEC-14-019 onward) and creates `docs/v2/RISK_REGISTER.md`. No app code, no SQL, no policy change. Lane stack
`clinicospr2b5` (offset 700); every DB run with `CLINICOS_LANE_PORT_OFFSET=700`.

## Decisions

| # | Decision |
|---|---|
| B5-1 | A real hole found here is written as an acceptance test that fails today, committed as `it.skip` with its SEC id (lane rule). **CI caveat:** `scripts/ci/assert-vitest-report.mjs` fails the run on any skipped test (G3 "0 skipped"), so the four skips below must be un-skipped by their fixes or converted by the lead before CI (suggestion: `it.fails` keeps them running as known failures and flips red when the fix lands). |
| B5-2 | D5 (11-P4) is recorded, not changed: `tests/auth/verify-aal-d5-db.spec.ts` pins today's behaviour; the triage and register rows say "awaiting PO D5". |
| B5-3 | Severity of the D-9 gap is Medium: an approved plan decision (14-PLAN D-9) is not implemented, and the gap is reachable with a stolen still-valid access token after "sign out everywhere". |
| B5-4 | Login limiter: no new test that trips GoTrue's per-IP sign-in limit (it would lock the loopback IP for 5 minutes and break every later spec of the run). The limit is verified as configuration (policy-as-code) and the per-account lockout gap is AUTH §4.4's known deviation (register). |
| B5-5 | `tests/integration/auth/auth-config-applied.spec.ts` is not lane-aware (Mailpit hard-coded at 54324): 3 of its cases fail on an offset stack. Not a product defect; not edited here (not mine); it passes on the default stack / CI. |

## What was verified (commands and counts from tool output)

Existing specs, lane stack, `CLINICOS_LANE_PORT_OFFSET=700 npx vitest run <files>`:

| Item | Spec(s) | Result |
|---|---|---|
| AUTH-08/09 clinic side: every `RECENT_AUTH_ACTIONS` entry refused with an 11-min password, TOTP owner asked for the code, password re-entry, enrol/unenrol, FT-06 refresh refused after time travel (15 days, 8 idle days) | `tests/auth/recent-auth-db.spec.ts` | 51 passed |
| AUTH-09 in the database (PostgREST with the same token), young factors, re-auth limiter (MEDIUM-1) | `tests/auth/review-fixes-11-db.spec.ts` | 5 passed |
| recent-auth rule matrix | `tests/auth/recent-auth.spec.ts` | 19 passed |
| sensitive actions: `session_is_live` + fresh membership + access on every entry; revoked session refused | `tests/auth/sensitive-actions-db.spec.ts` | 100 passed |
| sign out everywhere (`POST /auth/signout` global ends every session) | `tests/auth/signout-route.spec.ts` | 28 passed |
| revoked session on pages, `/api/session-status` 401 | `tests/auth/page-revoked-session.spec.ts` | 23 passed |
| H-AUTH: emailed-code session bound (600 s) at the token hook | `tests/auth/session-age-token-hook-db.spec.ts` | 53 passed |
| H-AUTH: proxy ends an emailed-code session > 600 s before any handler | `tests/api/proxy-session.spec.ts` | 9 passed |
| H-AUTH: hook `webhook-id` dedupe across instances (shared inbound store, 04-03c) | `tests/integration/auth/send-email-hook-dedupe-db.spec.ts` | 6 passed |
| FT-05 breached password refused (k-anonymity, hit/miss/down) and order of checks | `tests/auth/pwned.spec.ts`, `tests/auth/password-service.spec.ts` | 13 + 25 passed |
| session age helpers | `tests/auth/session-age.spec.ts` | 39 passed |
| invitation send/resend limiter `invite.tenant` (route and action 429 / refusal) | `tests/security/rate-limit-guard.spec.ts` | 17 passed |
| auth policy as code (incl. `rate_limit_sign_in_sign_ups` 30, captcha on staging/prod, hooks) | `tests/ci/auth-policy.spec.ts` | 14 passed |
| auth close (slow Auth, budgets) | `tests/auth/session-auth-close-db.spec.ts` | 11 passed |
| S-10 private signals (B member, anon, removed, locked cannot join private) | `tests/realtime/today-signals.spec.ts` | 12 passed |
| 40P01 mapping (unit) and slot-race retry | `tests/db/error-map.spec.ts`, `tests/scheduling/slot-deadlock-retry.spec.ts` | 80 + 1 passed |

pgTAP, `npx supabase test db --local supabase/tests/database/<file>`: `session_policy` 24/24 (FT-06 14-day/7-day at the
hook, emailed-code rule), `review_fixes_11` 75/75, `platform_rpcs` 80/80 (aal2 actor rule; aal1 admin refused),
`rate_limits` 33/33, `invitations_v2` 75/75, `today_board` 62/62, `queue_tokens` 34/34. All PASS.

New specs (this lane), two consecutive runs, each `Test Files 8 passed (8)`, `Tests 16 passed | 4 skipped (20)`:

| File | Cases | Proves |
|---|---|---|
| `tests/auth/verify-session-liveness-db.spec.ts` | 2 pass + 1 skip (SEC-14-019) | `session_is_live()` false for a token whose session was ended by global sign-out; `transfer_ownership`, `request_clinic_deletion` refuse it (RECENT_AUTH_REQUIRED), live control passes |
| `tests/auth/verify-aal-d5-db.spec.ts` | 4 pass | D5 baseline (below) |
| `tests/auth/verify-deadlock-concurrent-write-db.spec.ts` | 1 pass | a forced deadlock in `save_consultation_draft` answers `CONFLICT`/`CONCURRENT_WRITE`, no driver text, nothing written, retry succeeds (T-2) |
| `tests/auth/verify-today-max-rows-db.spec.ts` | 2 pass | a plain row-set read is cut at exactly 1000 without error (cap live); `getTodayBoard` returns all 1050 visits (no truncation) |
| `tests/auth/verify-realtime-public-channel-db.spec.ts` | 2 pass | local Realtime `private_only = f` (public access on, worst case); public joins of `today:<A>` by anon, clinic B and A's own member are let in but receive 0 signals while A's private join receives them |
| `tests/auth/verify-password-limiter-db.spec.ts` | 2 pass + 1 skip (SEC-14-020) | re-auth by password: 11th wrong guess of a session `rate_limited`; change password reaches GoTrue and maps `current_password_invalid` |
| `tests/auth/verify-invite-resend-db.spec.ts` | 2 pass + 1 skip (SEC-14-021) | each resend: version + 1, exactly one `email.invite` job per version (`invite:<id>:v<n>`); double click = two versions, two jobs; resend counts in `invite.tenant` |
| `tests/auth/verify-queue-token-grants-db.spec.ts` | 1 pass + 1 skip (SEC-14-023) | another clinic cannot update the token (RLS) |

Combined final run (every existing spec above + the 8 new files, one command): `Test Files 26 passed (26)`,
`Tests 522 passed | 4 skipped (526)`. `npm run typecheck` clean; `npx eslint tests/auth/verify-*.spec.ts` clean;
`tests/ci/doc-grep-gate.spec.ts` 7 passed.

Not run in this lane: e2e `tests/e2e/platform/access.spec.ts` (portal two factors) and `tests/e2e/auth/session-policy.spec.ts`
(CI PR lane runs them).

## Fails-without records (the skipped acceptance tests, run unskipped on the unfixed tree)

- SEC-14-019 (`verify-session-liveness-db`, D-9): all nine commands accepted the ended session's token. Captured answers:
  `{"api_key_create":"ok","api_v1_set_enabled":"ok","webhook_subscription_create":"ok","set_ai_opt_in":"ok","invite_staff":"ok","revoke_invitation":"ok","set_member_roles":"ok","retention_settings_set":"ok","request_tenant_export":"ok"}`
  → `AssertionError: api_key_create: expected 'ok' not to be 'ok'` (1 failed | 2 passed).
- SEC-14-020 (`verify-password-limiter-db`, D L-1): 25 of 25 wrong current passwords reached GoTrue (`current_password_invalid` ×25,
  no `rate_limited`) → `expected false to be true` (1 failed | 2 passed).
- SEC-14-021 (`verify-invite-resend-db`): the 4th resend of one invitation succeeded → `expected { success: true, …(2) } to match
  object { success: false }` (1 failed | 2 passed).
- SEC-14-023 (`verify-queue-token-grants-db`, S-11): the receptionist's direct UPDATE of `called_at`/`completed_at`/`priority`
  returned the row → `expected [ Array(1) ] to have a length of +0 but got 1` (1 failed | 1 passed).

## Inventory: session liveness in the sensitive definer commands (D-9)

Read from `pg_proc` on the lane stack (all migrations through 000200). `session_is_live()` is called only by
`private.recent_auth_ok`, and only for level `most-sensitive`.

| Has DB-side liveness | Command |
|---|---|
| Yes (`assert_recent_auth('most-sensitive')`) | `transfer_ownership`, `request_clinic_deletion` |
| No: recent auth `sensitive` only (password/TOTP ≤ 600 s, no liveness) | `api_key_create`, `api_v1_set_enabled`, `webhook_subscription_create`, `webhook_secret_rotate`, `private.webhook_subscriptions_reenable_guard`, `set_ai_opt_in`, `invite_staff` (owner/admin role), `resend_invitation` (owner/admin), `remove_member`, `suspend_member`, `reactivate_member`, `change_member_role` (owner/admin target), `platform.refund_payment_once` |
| No: no recent-auth step, no liveness | `invite_staff` (other roles), `resend_invitation` (other roles), `revoke_invitation`, `set_member_roles`, `cancel_clinic_deletion`, `request_tenant_export`, `tenant_export_download`, `retention_settings_set`, `privacy_request_decide`, `patient_restriction_lift`, `save_billing_profile`, `create_invoice`, `add_invoice_item`, `update_invoice_item`, `remove_invoice_item`, `set_invoice_discount`, `record_payment`, `collect_payment`, `complete_and_bill`, `cancel_invoice`, `refund_payment`, `void_invoice` |
| No (RLS writes, no command) | `api_keys` UPDATE (revoke), `webhook_subscriptions` DELETE; clinic settings writes. (`api_keys` / `webhook_subscriptions` INSERT have no policy: commands only, 000175.) |

The app layer asks `session_is_live` for every `SENSITIVE_ACTIONS` entry (100 cases green), so the gap is only a direct
PostgREST call with an access token that outlives its session (≤ 900 s).

## D5 (PO 11-P4, OPEN): current aal2 behaviour, exactly as implemented

Owner with a verified TOTP factor (`tests/auth/verify-aal-d5-db.spec.ts`, 4/4):
1. The password sign-in returns a working **aal1** session; GoTrue reports `nextLevel: aal2` and the login page then shows
   its code step (`app/(auth)/login/page.tsx`), but that step is a client prompt: the aal1 session already works if the
   user leaves the page.
2. At aal1 every screen's guard passes (`requireServiceContext` resolves clinic and owner role; the Today board reads under
   RLS). No proxy, layout or page check reads `aal` for clinic users.
3. At aal1 a sensitive action without a recent-auth step writes: the role editor `setMemberRoles` (PO D4) changed a nurse
   to a doctor. (Same for the other `SENSITIVE_ACTIONS` not in `RECENT_AUTH_ACTIONS`: settings, billing, refunds, privacy.)
4. Only the D-11 list (`RECENT_AUTH_ACTIONS`) needs aal2 with a code ≤ 600 s old: `createApiKey` answers the "totp" step and
   the database command refuses the same token (`RECENT_AUTH_REQUIRED`), nothing written.
5. Platform admins: aal2 + two factors for every portal screen (`features/platform/guard.ts`; e2e
   `tests/e2e/platform/access.spec.ts`, not run in this lane), aal2 for every `platform.*` RPC (pgTAP `platform_rpcs` 80/80).
   The two-factor rule is routing only: the database requires aal2 (one factor) by design (13C D-3).

## Proposed 14-TRIAGE rows (written to 14-TRIAGE.md by this lane)

SEC-14-019 .. SEC-14-036 written to `14-TRIAGE.md` (columns Source | Finding | Severity | Status | Proof | Commit).

## Fixes routed to the lead (not implemented here)

1. **SEC-14-019 (Medium) D-9 DB-side liveness** — SQL, B3 migration (000201). Proposed:
   ```sql
   CREATE FUNCTION private.assert_session_live() RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$
   BEGIN
     IF NOT public.session_is_live() THEN RAISE EXCEPTION 'SESSION_REVOKED' USING ERRCODE = '42501'; END IF;
   END $$;
   ```
   (a) `private.recent_auth_ok`: ask `session_is_live()` for both levels (covers every D-11 command at once);
   (b) `PERFORM private.assert_session_live();` first in the D-9 commands without a recent-auth step (table above: staff,
   export, privacy settings, billing owner actions, refund/void/cancel); (c) `api_keys_update` / `webhook_subscriptions_delete`
   policies: `AND public.session_is_live()`. App: map `SESSION_REVOKED` to the signed-out answer (`mapDbError` 42501 →
   FORBIDDEN today; add the reason). Measure with `command-latency.ts` (D-9 budget + 1 ms p95). Acceptance: un-skip
   `tests/auth/verify-session-liveness-db.spec.ts` SEC-14-019 (extend the list if (b) grows). pgTAP: one file asserting
   each listed command refuses a JWT whose `session_id` has no `auth.sessions` row.
2. **SEC-14-020 (Low) per-account limiter on change password** — app code `features/auth/service.ts#changePassword`: before
   `updateUser`, `enforce(db, "auth.reauth.session")` and `enforce(db, "auth.reauth.user")` (the 11-07 MEDIUM-1 buckets; same
   budget as re-auth), answer `over_request_rate_limit` when limited. No SQL if the existing policies are reused.
   Acceptance: un-skip SEC-14-020 in `tests/auth/verify-password-limiter-db.spec.ts`.
3. **SEC-14-021 (Low) per-invitation resend cap (AUTH §4.4: 3 per invite)** — either a new limiter policy keyed by the
   invitation id (SQL: `private.rate_limit_policies()` row, B3) called in `features/staff/actions.ts#manageInvitation`, or a
   resend counter in `resend_invitation`. Acceptance: un-skip SEC-14-021 in `tests/auth/verify-invite-resend-db.spec.ts`.
   Alternatively the PO accepts the 20/hour clinic budget as enough (register row).
4. **SEC-14-023 (Low) S-11 queue token column grants** — SQL: `REVOKE UPDATE (priority, called_at, completed_at) ON
   public.queue_tokens FROM authenticated;` (no app writer uses `from("queue_tokens")` for writes; the commands are definers),
   or a write-once guard. Acceptance: un-skip SEC-14-023 in `tests/auth/verify-queue-token-grants-db.spec.ts`; B1's generated
   matrix may need the same cell.

## Registry changes needed (lane B3 owns them)

- pgTAP: none from this lane (no pgTAP file added). If fix 1 adds a pgTAP file, B3 adds it to REQUIRED_FILES and the FLOOR.
- Vitest: 8 new files, 20 cases (16 run, 4 skipped today). `scripts/ci/assert-vitest-report.mjs` REQUIRED_FILES may list them
  (B3); its 0-skip rule needs the skips resolved first (B5-1).
- No migration, `EXPECTED_MIGRATION`, schema snapshot or `types/database.ts` change.

## For the PO

- D5 (11-P4): decide "aal2 on every screen once an owner enrols" vs "sensitive actions only" (current). Baseline above.
- Sign the risk register rows (`docs/v2/RISK_REGISTER.md`), including the two accepted earlier under CTO delegation.
- 14-P3: confirm hosted Realtime "Allow public access" is off on staging and production (not testable from here).
