# V2-11 reviews (fresh Opus agents, given the plan and `git diff origin/feature/v2...HEAD` only)

## Adversarial security review (findings as reported; triage below)

- **HIGH-1 Recent-auth (D-11) enforced only in the Next server layer; the same writes are open via PostgREST.**
  `transfer_ownership` (000173:178-250, EXECUTE authenticated, no aal/amr check); `change_member_role` (role grants);
  authenticated keeps INSERT on `webhook_subscriptions (… endpoint_url, signing_secret …)` (000163:895-898) and on `api_keys` with a
  chosen `key_hash` (000057:133 + 000164 M-3); `api_v1_set_enabled`, `webhook_secret_rotate`. The auth cookie is readable by JS
  (`lib/supabase/client.ts:88`), so a stolen/unattended session's token can call these directly. Fix: `private.recent_auth_ok(level)`
  in SQL (reads `auth.jwt()` `amr`/`aal`, verified factors in `auth.mfa_factors`, 600 s rule) called by those functions; move webhook and
  API-key creation into DEFINER RPCs that call it; revoke the direct INSERT grants.
- **HIGH-2 TOTP enrolment needs no recent auth.** `features/auth/security.ts:274-302`; `lib/auth/recent-auth-rules.ts:62-66`. An attacker
  on an unattended aal1 owner session (no factor) enrols their own TOTP (app action or GoTrue `/factors` directly), reaches aal2 with a
  fresh `totp` amr and passes every D-11 action; the real owner is locked out of unenrol. Fix: enrolment behind
  `requireRecentAuth("sensitive")` (= password for an unenrolled user); and in `recentAuthVerdict` + SQL, a factor verified < ~24 h ago
  counts only if the session also holds a `password` amr within 600 s before the factor's verification.
- **MEDIUM-1 (FF-11 raised) Server-side re-auth shares one GoTrue per-IP bucket for the whole platform.** `features/auth/security.ts:256`,
  `:246`, `:370-372`; `config.toml:35-37` (30 per window). Any member can loop `reauthenticateAction` with wrong passwords and block re-auth
  for every user. Fix: per-user/per-session app rate limit (`lib/rate-limit/limit.ts` `enforce`) on `reauthenticateAction` and
  `confirmEmailChangeAction`; better, re-auth in the browser so GoTrue sees the client IP.
- **MEDIUM-2 TOTP at sign-in is browser-only; the password alone gives full access.** `app/(auth)/login/page.tsx:84-94`; nothing requires
  aal2 for a user with a verified factor. Matches AUTH §4.6 ("aal2 for sensitive actions") — a design decision, to raise at the gate.
- **MEDIUM-3 `log_auth_event` lets users forge their own history; each call counts up to 200k rows.** 000174:213-280 (EXECUTE authenticated;
  line 257 count). Fix: revoke EXECUTE from authenticated and write from a trusted path (or mark rows client-reported); maintained counter
  instead of `count(*)`; per-user per-minute limit.
- **L-1** `patient_profile(p_record_view)` (000172:109): the audit row depends on a caller boolean; `patient_history_page` reads without an audit
  row (direct table SELECTs were already unaudited).
- **L-2** D-11 covers grants only: with a stolen owner session `updateStaffMember` (demote a co-owner) and `removeStaff` need no recent auth.
- **L-3** A suspended member's webhooks keep delivering (API keys do stop).
- **L-4** Idle sign-out puts the email in the URL (`/login?email=`): history on shared devices, access logs, RUM.
- **L-5** `secure_password_change = false` (config.toml): a stolen session can change the password then pass password re-auth (hosted
  setting unverified).
- Checked sound: the five migrations' search_path/grants/INVOKER reads/caps/LIKE escaping/cross-clinic NULL; suspend/reactivate/transfer
  guards; team_page/team_member_auth; the session hook and proxy; document void + share-token trigger; public pages (no new fields);
  the time-travel helper (docker exec only); every listed Server Action calls `requireRecentAuth` server-side.
- Verdict: not ready as a security gate until HIGH-1 and HIGH-2 are fixed and MEDIUM-1 has at least the per-user limit; MEDIUM-2 needs a PO decision.

## Independent review (findings as reported)

- **M-1** Issuing a referral or marking a notification read from the record writes a second `patient.view` and pays a full RSC refresh:
  `features/referrals/actions.ts:35-36` (`revalidate('/patients/<id>')`), `:71-72` (`revalidate('/patients/[id]','page')`),
  `features/notifications/actions.ts:15-17,51,65` (`revalidatePath('/','layout')`). Fix: drop them; client cache update; e2e counts
  `patient.view` = 1 after issuing a referral.
- **M-2** Documents tab upload hard-codes title, `document_type: lab_report`, `is_abnormal: false`, no `report_date`/`notes`
  (`components/patients/profile/documents-tab.tsx:58-67`); the deleted v1 let staff set all six and filter abnormal. Fix: details step; e2e
  uploads `imaging` + abnormal and asserts the row.
- **L-1** Idle guard relies on one `setTimeout`; on return after a frozen background tab the page is uncovered before sign-out
  (`components/shell/idle-guard.tsx:16-33`); J-A7 covers only the record and uses `waitForTimeout(500)`.
- **L-2** `save.O.suspend` 5/4 vs the plan's (1,1): documented deviation (11-NOTES), not a raised ceiling.
- **L-3** Visits register: Previous to page 1 turns a preset into a custom range (`visits-register-view.tsx:102-109`).
- **L-4** Settings layout has no tab for `/settings/ai` (V2-12B).
- **L-5** `setReferralDirectoryListing` does not move `clinic_versions.settings` (column not in `private.cv_tenants_update`).
- **L-6** `reloadPatientProfile` returns the full profile without an audit row (`features/patients/profile-actions.ts:40-47`).
- Checked sound: register SQL and pgTAP, document void, staff lifecycle/transfer, 308 redirects, public page fields, codemod tokens and
  enforcement, live rejoin.
- Verdict: no High; fix M-1 and M-2 (and L-1) in 11-07.

## Triage (CTO, delegated; one fix round 11-07, migration 000175_review_fixes_11)

| Finding | Decision |
|---|---|
| A HIGH-1 | Fix: `private.recent_auth_ok(level)` in SQL, called by `transfer_ownership`, `change_member_role` (owner/admin grants and owner/admin demotion), `api_v1_set_enabled`, `webhook_secret_rotate`, the clinic AI opt-in write; API-key and webhook creation through DEFINER RPCs calling it, direct INSERT grants revoked; pgTAP proves a direct RPC/INSERT at aal1 without a fresh password is refused. Done 45f2821c (11-07). |
| A HIGH-2 | Fix: TOTP enrolment behind `requireRecentAuth("sensitive")`; a factor verified < 24 h ago counts only with a `password` amr within 600 s before its verification (app and SQL rule). Done 45f2821c (11-07). |
| A MEDIUM-1 | Fix: per-user and per-session `enforce` limit on `reauthenticateAction` and `confirmEmailChangeAction`. Moving re-auth to the browser is backlog. Done 45f2821c (11-07). |
| A MEDIUM-2 | PO decision (11-P4): require aal2 for every screen once an owner enrols TOTP. Today follows AUTH §4.6 as written. |
| A MEDIUM-3 | Fix: maintained counter instead of `count(*)`; per-user per-minute limit. EXECUTE stays with `authenticated` (actor is `auth.uid()`; a user can only write their own history); rows from the client path are marked `source = 'app'`. Done 45f2821c (11-07). |
| A L-1, I L-6 | Fix L-6 (answer limited to the allergy list); L-1 backlog (direct reads were already unaudited; V2-13 audit work). Done 45f2821c (11-07). |
| A L-2 | Fix: owner/admin demotion and removal behind recent auth (with HIGH-1). Done 45f2821c (11-07). |
| A L-3 | Backlog (V2-12 webhook governance): suspended member's webhooks. |
| A L-4 | Fix: prefill from `sessionStorage`, no email in the URL. Done 45f2821c (11-07). |
| A L-5 | PO check folded into 11-P3 (hosted "secure password change"). |
| I M-1, M-2, L-1, L-3, L-4, L-5 | Fix. Done 45f2821c (11-07). |
| I L-2 | Accepted as documented. |
| CI run 46326048421 (14 e2e failures) and FF-15 | Fix in the same round. Done 45f2821c (11-07). |

## Re-check (one-time re-check of the review Highs after 11-07; fixes in 11-07b, commit 90fa3b93)

| Finding | Re-check verdict | 11-07b |
|---|---|---|
| A HIGH-1 | Partially closed by 11-07: `invite_staff` / `resend_invitation` still let an owner issue an owner/admin invitation on a stale session (consuming it grants the role); `suspend_member` / `reactivate_member` of an owner/admin had no recent-auth check (MEDIUM); a member could re-enable a disabled webhook by direct UPDATE (LOW). | **Closed** by 90fa3b93: `assert_recent_auth('sensitive')` in all four commands for owner/admin (000175 edited in place, E-90), the app gates (`staff.invite`, `staff.invite.resend`; suspend/reactivate gated by the database command, E-93), the re-auth dialog in the invite sheet, the resend button and the status dialog; webhook re-enable trigger (E-94). pgTAP 20 new cases, Vitest (app + PostgREST), e2e on three projects. |
| A HIGH-2 | Closed by 11-07; residual: the 24-hour escape let a factor enrolled on an unattended session count after a day. | **Residual fixed** by 90fa3b93: no escape at any factor age (TS and SQL, E-91 supersedes E-77); a session older than the factor gets the `password_totp` step (password and code in one dialog; J-A11 step 4). GoTrue's MFA added/removed notices enabled locally (E-95; hosted 11-P3, route FF-19). |
| A MEDIUM-1 | Closed as triaged (per-session and per-user buckets); residual: GoTrue's per-IP bucket for server-side re-auth (browser re-auth is backlog, FF-11). | No change. |
| A MEDIUM-3 | Closed (counter, per-minute limit, `source = 'app'`). | No change. |
