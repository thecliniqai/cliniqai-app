# V2-11 Profile, registers, staff, settings and public pages: summary

**Outcome:**
- The Patients, Visits and Referrals registers page in SQL. Search and filters live in the URL.
- A patient opens in one round trip. Tabs are deep links. "Labs" is now "Documents", and a document can be voided.
- An owner runs the whole staff lifecycle: invite, resend, revoke, suspend, reactivate, remove and transfer ownership.
- An owner can turn on TOTP. Sensitive actions ask for recent authentication. The check runs in the server and in the database.
- Sessions end at 14 days, or after 7 idle days. The app enforces both on Supabase Free. Auth events are kept 180 days.
- Public token pages pass axe at 320 px. Profile has "Install app" and "Check for updates".
- The v1 UI is gone. Orphan count is 0, the palette reset is on, and every ui-policy rule blocks with an empty baseline.

**Status:** merged 2026-11-30 (PR #27, merge `2e630e1c`, CI run 46490438140). Branch `v2/phase-11-profile-registers-settings`, one PR into `feature/v2`. Migrations 000170 to 000175. The PR number and merge SHA are recorded by the orchestrator. Evidence, reviews and triage: `11-VERIFICATION.md`.

## What shipped

| Plan | Migration | Changes |
|---|---|---|
| 11-00 | 000170 `today_board_balance` | V2-10 carry-overs. The live client rejoins a deaf channel (10-P5, `lib/live/live-channel.ts`, `live-core.ts`). `today_board` balance is set-based (F-9; local p95 412.9 to 191.7 ms). `refund_payment` passes `p_expected_version` in the latency script (E-10). |
| 11-01 | 000171 `registers` | `patients_page`, `visits_page`, `referrals_page` in SQL. Keyset, 50 rows a page, counts capped at 1,000. Search is debounced at 200 ms. Visits metrics stay exact over the filter. R-35 referral directory switch. The v1 encounter modal is deleted. |
| 11-02 | 000172 `patient_profile` | One `patient_profile` call. `patient.view` is written in that call (E-22). Tabs are sub-routes. History is paginated at 20 a page with URL filters. Documents tab with void (`void_patient_document`) and a trigger that stops new share links on a voided document. Allergy editor and AI-objection toggle. v1 profile files deleted. |
| 11-03 | 000173 `staff_lifecycle` | `suspend_member`, `reactivate_member`, `transfer_ownership` commands. `team_page` read. Invites UI with resend, revoke and expiry. `/join` restyled. Settings regrouped to `/settings/{clinic,team,schedules,plan,integrations}` with 308 redirects from the old URLs. Collections added to nav. |
| 11-04 | 000174 `session_policy_auth_events` | Owner TOTP: enrol with QR and key, turn off behind recent auth. `requireRecentAuth`. Owner email change with codes to both addresses. Session policy: the access-token hook refuses at 14 days and at 7 idle days, adds `sess_iat`, and `proxy.ts` checks it. Idle sign-out on consult, patient and Rx screens. `ops.auth_events` (180 days, capped). Sign out everywhere. |
| 11-05 | none | Public pages rebuilt on V2-06 parts, 320 px first. Profile "Install app" and "Check for updates". Journey 10 (sink provider, signed delivery report). |
| 11-06 | none | Palette codemod (`scripts/ui/palette-codemod.mjs`): 1,338 classes in total (tracer 137, tree 1,201), 0 unmapped. Palette reset in `globals.css`. Every ui-policy rule enforced with an empty baseline. jsx-a11y at error (39 fixed). Five v1 orphans deleted. `docs/temp/free-nextjs-admin-dashboard-main` removed. Overlays moved to Dialog and Sheet. |
| 11-07 | 000175 `review_fixes_11` | Fixes for the adversarial and independent review Highs and Mediums. Database recent-auth gate. Key and webhook creation moved to definer commands. Direct INSERT revoked. Rate limits for re-auth. Counter for auth events. Other items from the triage table. |
| 11-07b | 000175 (edited in place, E-90) | Re-check of the review Highs: invite and resend for owner or admin, suspend and reactivate for owner or admin, webhook re-enable guard, and no 24-hour escape for a new factor (E-91). GoTrue MFA notices enabled locally (E-95). |

## Migrations and the renumber

The plan named the migrations 000150 to 000154. Two decisions moved them:
- **E-9 (11-00):** the F-9 fix took 000150, so each later file moved up by one.
- **E-69 (CTO decision, 2026-11-29):** the set moved above `feature/v2`'s highest migration (000169, V2-12A and V2-12B). Otherwise the migration-immutability gate fails. V2-13 shifts its own numbers on its own branch.

| Built as (plan) | Now | Plan |
|---|---|---|
| 000150 `today_board_balance` (planning: none) | 000170 | 11-00 |
| 000151 `registers` | 000171 | 11-01 |
| 000152 `patient_profile` | 000172 | 11-02 |
| 000153 `staff_lifecycle` | 000173 | 11-03 |
| 000154 `session_policy_auth_events` | 000174 | 11-04 |
| 000175 `review_fixes_11` | 000175 (reserved; used) | 11-07 |

The NOTES sections keep the numbers as built. Staging applies 000170 to 000175 in order after 000169. None of them has been applied to a hosted database. 000175 was edited in place (E-90). It was never applied to a shared database.

## Decisions for the PO

- **Renumber (E-9, E-69).** See above. Staging must apply the files in order.
- **Recent authentication for TOTP users (E-48, E-80, E-91).** An enrolled owner's sensitive action needs a fresh TOTP sign-in (aal2 with a `totp` entry at most 10 minutes old). A TOTP user cannot re-authenticate with the password alone. A new factor counts only if the session holds a password sign-in at or after the factor's enrolment time minus 600 s. There is no 24-hour escape.
- **TOTP prompt is a notice (E-52, FF-12).** The owner sees a non-blocking prompt in the shell, not a separate step after onboarding. The prompt waits 30 days after dismissal.
- **aal2 on every screen (A MEDIUM-2, 11-P4).** Today aal2 applies to sensitive actions only, as AUTH §4.6 is written. The PO decides whether every screen needs aal2 once an owner enrols.
- **Auth event caps (E-54, E-82).** 200,000 rows in total, 50 events per user per day, and 10 per user per minute. Past the caps, rows are dropped and an overflow counter counts them.
- **Tokens without `sess_iat` (E-55).** The proxy does not end them. The hook refuses their next refresh. Nobody is signed out in a mass event at deploy.
- **Visible behaviour changes.**
  - Receptionist and admin no longer see allergies and chronic conditions on the profile (E-24). The v1 page showed them to every role.
  - The non-doctor "View" encounter modal is gone. Roles without `consultations:view` get a "Record" link (E-16).
  - Receptionist and admin see a "Referrals are clinical records" notice on the referrals page (E-18).
- **Collections on the phone bottom bar (E-43).** Collections is never on the phone bottom bar. "Collections" is 11 characters, and the design test caps captions at 9. The PO may pick a shorter label (IA wording).
- **Public token limiter and the proxy (E-83, 11-P3).** The limiter trusts the first `x-forwarded-for` entry. Vercel overwrites that header. Staging and production must be served on Vercel with no proxy in front.
- **Owner and admin suspension gated in the database only (E-93).** This keeps the suspend save inside its latency ceiling. The app adds no pre-read.
- **Journey 10 reads the queue row (E-58, FF-14).** No staff screen shows a message's delivery status yet.
- **Directory switch is not a V2-07 command (E-19).** It is a boolean, idempotent by value, so no version or replay is needed.

## Open forward-fix items

Owners and venues come from the NOTES. Where the NOTES name no venue, the row says so. The PO should assign it at the close.

| FF | Severity | Plan | Item | Owner or venue |
|---|---|---|---|---|
| FF-2 | medium | 11-01 | `visits_page` p95 is about 110 to 120 ms over a 47-day range of 50,000 visits (target 80 ms). | V2-14 perf pass |
| FF-19 | medium (hosted) | 11-07b | The send-email hook route drops the two MFA notice types. GoTrue's MFA notices would not reach users on staging or production. | Must ship before 11-P3 turns the notices on. No owner named in the NOTES |
| FF-20 | low | 11-07b | An app-path factor change sends two emails (the app's notice and GoTrue's). | Drop the app notice once FF-19 ships |
| FF-1 | low | 11-00 | `live_dropped` RUM count semantics. | V2-14 RUM catalogue review |
| FF-3 | low | 11-01 | Referral list service functions are used only by Vitest. | No venue set |
| FF-5 | low | 11-02 | The history's WhatsApp Rx and receipt buttons are not rebuilt. | No venue set |
| FF-8 | low | 11-03 | Macros settings page (09B hand-off) not built. Deferred from V2-11 under CTO authority. | Backlog P2-14 (V2-14 target) |
| FF-9 | low | 11-03 | `owner_is_practicing_doctor` applies to every owner, so an admin made owner by transfer is listed as a doctor. | Decide at V2-13 (clinic settings) |
| FF-11 | low | 11-04, 11-07 | GoTrue's per-IP sign-in limit counts the app server's address for re-auth. Browser re-entry is backlog. | Watch the hosted sign-in limit; backlog |
| FF-12 | low | 11-04 | No TOTP prompt right after onboarding. The next sign-in shows it. | No venue set |
| FF-14 | low | 11-05 | No staff screen shows message delivery status. | V2-12 messaging governance or V2-14 |
| FF-16 | low | 11-06 | Legacy v1 props on `Button` (96 importers), `Field` (38), `Badge` (18) and `PhoneInput` (4) remain. The `text-h3` part was fixed in 11-07 (E-87). | Later sweep (V2-14) |
| FF-18 | low | 11-07 | Stale-session devices run in a plain context on the phone projects. | No venue set |
| FF-21 | low | 11-07b | The command-latency script cleanup cannot delete register visits that hold clinical notes. Local data only. | No venue set |

Closed in this phase: FF-4, FF-6, FF-7, FF-10, FF-13, FF-15 and FF-17 (see the NOTES). FF-16's `text-h3` part is closed too (E-87).

Backlog from the review triage: A L-1 (history reads without an audit row; V2-13 audit work), A L-3 (a suspended member's webhooks keep delivering; V2-12 webhook governance), and re-auth in the browser (FF-11).

## Deviations from the plan

- **URL moves deferred (X-1, A-1).** `/records/*` and `/visits/[id]/consult` stay where they are until v2.1. Labels and nav groups follow the IA now.
- **Bundle budgets stay report-only (X-2, A-2)** until V2-15. Every other M5 guard blocks.
- **Journey ID (X-3, A-3).** The MFA journey is J-A11. Idle sign-out is J-A7.
- **jsx-a11y at error (X-4, A-2).** `no-explicit-any` stays `warn` (V2-14 sweep).
- **Migration numbers** moved (see above).
- **`my_account_security()` (E-47)** replaces `my_last_sign_in()`. It returns the last sign-in and the newest verified TOTP factor in one call.
- **Allergies and chronic conditions** are answered only for clinical roles (E-24).
- **Billing tab** uses one PostgREST read, not a SQL function (E-30).
- **Journey 2** grants the clinic's trial with the test helper. The trial checkout is V2-13b (E-42).
- **Journey 10** reads `communication_queue` and the delivery audit row, not a UI status (E-58).
- **Directory switch** is an action, not a command (E-19). **AI objection** is a direct RLS update, not a command (E-27).
- **Plan split point.** 11-04 was planned to split after step 3. It was built in one pass (all six steps).
- **Reviewers.** The plan named Sonnet for the isolated reviewer. Both reviews were fresh Opus agents (`11-REVIEW.md` header; E-3).
- **`save.O.suspend`** measured 1,008 to 1,035 ms against the 500 ms report-only target. The ceiling (5 calls, depth 4) holds.

## Hand-offs

- **V2-12:** messaging governance builds on journey 10's path. API keys and webhooks already sit behind recent authentication. The suspended-member webhook gap (A L-3) is V2-12 work.
- **V2-13 (DPDP):** erasure must cover `ops.auth_events` by user id.
- **V2-13c:** platform-admin TOTP (J-A8) and lost-factor reset (`deleteFactor`).
- **V2-14:** `no-explicit-any` sweep; the `visits_page` perf pass (FF-2); the RUM review (FF-1).
- **V2-15:** bundle budgets go blocking.
- **v2.1:** `/records/*` URL moves (X-1); structured labs (P2-13).
- **V2-13b:** SaaS invoices use `lib/fy` (from V2-10).

## V2-10 items this phase did not close

- **F-8 (low, V2-10):** pdfkit's ToUnicode entry for the receipt footer period. The NOTES do not mention it.
- **F-12 (low, V2-10):** the server action `getInvoiceReceiptPdfSignedUrl` has no UI caller. V2-10 asked for its removal "when V2-11 touches receipts". 11-NOTES do not record that receipts were touched, so it stays open. The PO or the orchestrator decides.
