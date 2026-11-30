# V2-11 Profile, registers, staff and settings, public pages: execution notes

Executor: Claude (Opus), CTO authority delegated by the PO (hard target 6 Dec 2026). Counts and results below are copied
from tool output; evidence lives in `evidence/` and the CI run.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| MAP | Migration numbers (E-69, 2026-11-29): 000150 -> 000170_today_board_balance, 000151 -> 000171_registers, 000152 -> 000172_patient_profile, 000153 -> 000173_staff_lifecycle, 000154 -> 000174_session_policy_auth_events; 000175 reserved for review fixes. Sections below keep the numbers as built. | migration-immutability gate (CI static). |
| E-1 | Branch `v2/phase-11-profile-registers-settings` off `origin/feature/v2` at 29551811 (V2-10 close merged). | The plan's branch name; the plan was already on feature/v2. |
| E-2 | Planner recommendations X-1..X-4 accepted as written. | Accepted by the PO's delegation brief. |
| E-3 | Plans are built one at a time by fresh Opus executor agents on the one local stack (brief: `EXECUTOR-BRIEF.md`), `npm run stack:recycle` between them; both reviews by fresh Opus agents. | Keeps each executor's context on one plan; the stack is single-user; the delegation brief asks for Opus reviews. |
| E-4 | V2-10 carry-overs are a small plan 11-00 run first: 10-P5 (live client rejoins when the heartbeat finds a missed `clinic_versions` change while joined, setAuth before subscribe, with a recovery test) and F-9 (today_board p95 vs the per-row `invoice_balance` call, set-based fix if so). 10-P4 (Collections nav entry for holders of the billing collections read permission) is built in 11-03 with the nav update. | CTO decisions from V2-10 (yes on 10-P4 and 10-P5); 11-00 touches no screen the later plans rebuild. |
| E-5 | Git identity for commits is `Claude <noreply@anthropic.com>` passed per command. | No configured identity in the checkout; matches earlier phases. |
| E-6 | (11-00) 10-P5: the rejoin rule lives in the pure live core (`lib/live/live-core.ts`): a check that finds a missed version while SUBSCRIBED (the existing `live_dropped` case) opens a 2 s grace; no frame at all on the channel in that window = deaf: badge not Live, `deps.rejoin()`. Backoff: first rejoin at once, then a gap of 30 s doubling to 300 s, reset by any signal; a still-deaf channel is retried on a later beat once the gap allows. | The grace avoids rejoining on a broadcast that merely raced the check (frames arrive ~12 ms after commit); the backoff bounds a server that keeps a join deaf; deafness clears on any frame or a new join so a quiet clinic stays Live. |
| E-7 | (11-00) The channel handling moved out of `provider.tsx` into `lib/live/live-channel.ts` (pure, fake-client testable): setAuth before every subscribe (N1), a join awaits the previous channel's removal (realtime-js returns the existing channel of the same topic until it is removed), statuses/frames of a non-current channel are ignored, at most one rejoin in flight. | A Vitest of the provider would need a DOM/React harness the unit lane does not have (node environment); the module keeps the provider a thin wiring layer. |
| E-8 | (11-00) 10-P5 e2e not extended: the deaf state needs the local Realtime tenant's 10-minute rebalance inside the measured window (10-NOTES reproduction took 10.5 min per case); the Vitest recovery test covers the logic, the existing live e2e specs were re-run for regressions. `calendar.spec.ts`'s `monthDelivers` probe is kept. | Not cheap; the brief makes the e2e optional ("if cheap"). |
| E-9 | (11-00) F-9 fixed in NEW migration `000150_today_board_balance.sql` (today_board CREATE OR REPLACE from its 000143 body; the board's live invoices in a CTE `inv`, their net paid in one aggregate `bal` = Σ payments - Σ refunds over `invoice_id IN (inv)`, joined). 11-PLAN's migration numbers shift by one: 000151_registers, 000152_patient_profile, 000153_staff_lifecycle, 000154_session_policy_auth_events, 000155 review fixes. | Measured cause (p95 412.9 -> 191.7 ms, see 11-00); 000150 as the orchestrator directed; same signature and ACL. |
| E-10 | (11-00) `scripts/perf/command-latency.ts` `refund_payment` now passes `p_expected_version` (read with the admin client outside the timed region). | Since 000145 L-3 every timed call was INPUT_INVALID (105 of 105 failed in 10-06 and in this run's baseline): the row timed the error path. |
| E-11 | (11-01) Migration is `000151_registers.sql` (E-9 shift). The three reads share two private IMMUTABLE helpers (`register_cursor_ok`, `register_query`) called once per call, never per row (the 000145 M-1 lesson); every read is `plan_cache_mode = force_custom_plan` like billing_collections. | One cursor and one search rule; no per-row non-inlined function. |
| E-12 | (11-01) Search under 2 letters and under 3 digits is no filter (`searched: false`), not "no rows". | A register shows its list while the first key is typed; search_patients' typeahead rule (nothing) suits a picker, not a register. |
| E-13 | (11-01) `p_limit` above 100 is capped (clamped) at 100, below 1 refused (NULL). | Plan: "p_limit capped at 100". |
| E-14 | (11-01) Visits metrics (total, completed, in consultation, waiting, billed) stay exact over the whole filter; the range is bounded to 366 clinic days (custom), and `total` for Pagination is capped at 1,000 (D-1). Billed = Σ total of the visits' invoices RLS lets the caller read (old service parity: all statuses; a doctor sees own visits' bills). Row balance follows `private.invoice_balance` (payments − refunds; 0 for cancelled/void), not the old payments-only figure. | Small clinics; a bounded range keeps the count an index range scan; the balance now matches the bill sheet. |
| E-15 | (11-01) Clinical parts of a visits row are gated in SQL on top of RLS: diagnoses only with consultations:view, prescription only with prescriptions:view; invoices by RLS. Search never reads diagnoses, reasons or allergies. | Receptionist/admin see no clinical fields (plan test); explicit gate documents it. |
| E-16 | (11-01) The v1 read-only encounter modal (non-doctor "View") is deleted: roles without consultations:view get a "Record" link to the patient profile (11-02 rebuilds its history); doctor/nurse/owner keep "Open" (consult). `alert()` share errors became toasts. | The register carries only what the row shows (narrowest output); the modal needed every visit's notes/vitals/Rx items. |
| E-17 | (11-01) A visits cursor link pins the read range as `preset=custom&start&end` (as collections pins from/to), so the preset buttons show "Custom range" on page 2+. | A "today" cursor must not apply to the next clinic day. |
| E-18 | (11-01) `/referrals` stays open to patients:view (IA Records group, nav unchanged); `referrals_page` needs consultations:view (the referrals RLS); receptionist/admin read a "Referrals are clinical records" notice with no call (before: an empty list). | No nav/IA change in 11-01; no dead link. |
| E-19 | (11-01) R-35 directory toggle: new action `setReferralDirectoryListing` (clinic:manage, sensitive `clinic_settings.referral_directory`, audit `clinic.settings.update` with `fields_changed: [referral_directory_listed]`) through the existing `tenants_update` policy; a Switch (applies on the server's answer). Not a V2-07 command (no version/replay): a boolean opt-in, idempotent by value. | Smallest safe write; settings regroup (11-03) can move it. |
| E-20 | (11-01) Removed the unused list actions `getClinicVisitsRegister`, `getOutboundReferrals`, `getInboundReferrals` (guard manifest updated); the referral service list functions stay (their Vitest specs use them). `Pagination` gained `totalCapped` ("of 1,000+"). | Less action surface. |
| E-21 | (11-02) Migration is `000152_patient_profile.sql` (E-9 shift). | Orchestrator numbering. |
| E-22 | (11-02) `patient_profile(p_tenant_id, p_patient_id, p_record_view)` is VOLATILE INVOKER: with `p_record_view` true it writes `patient.view` through `log_audit` in the same call (fail-closed, as `view_patient_record` since 09E-14a), not after the response (the older 09E R-12 wording in 11-PLAN step 1). | Keeps the fail-closed rule; one round trip either way. |
| E-23 | (11-02) The record's layout makes the one profile call and hands the answer to a client provider (`components/patients/profile/profile-context.tsx`); Overview and Consent draw from it (0 calls on a tab switch); Visits, Documents, Billing make one read each. `revalidatePath` removed from `updatePatient`, the three consent actions and `uploadLabDocument`: it re-renders the layout (a second `patient.view` row); the tabs apply each answer locally. | "once per opening, not per tab" (D-3) without a request-order race; 09E R-11 (no revalidatePath on a hot path). |
| E-24 | (11-02) Allergies and chronic conditions are answered only with consultations:view (receptionist/admin: null; the v1 page showed them to every role). | Narrowest output (shared rules); the clinical roles see the allergy strip. |
| E-25 | (11-02) A document void moves no `clinic_versions` domain (no live screen shows documents); audit `patient_document.void` metadata `{new_status, removed = links revoked}`, never the free-text reason (kept on the row). | No domain fits; no PHI in audit metadata. |
| E-26 | (11-02) A voided document takes no new share link: BEFORE INSERT trigger `private.share_token_document_live` (DEFINER, reads the document FOR SHARE so a link created during a void waits and is refused). | Revocation alone would leave a window for a new link (T-11-09). |
| E-27 | (11-02) The AI-objection switch is a direct RLS update of `ai_processing_objected` (existing stamp, audit and clear-guard triggers), not a V2-07 command; the confirm-class request id is accepted and unused (idempotent by value). Clearing follows the database rule (doctor, receptionist, practising owner; 000092/000094), not "doctor or owner". | Smallest safe write; the database already enforces and audits. |
| E-28 | (11-02) `updatePatient`: chronic conditions not sent are unchanged (before: cleared, so the front desk's edit was refused whenever the patient had any). | The edit sheet of a non-clinical role cannot read them (E-24). |
| E-29 | (11-02) History rows: reason to every role (a front-desk field, as visits_page); clinical notes, vitals and diagnoses with consultations:view; Rx lines with prescriptions:view; the Rx PDF button only with prescriptions:edit (09C note); receipt PDF with billing:view. The v1 WhatsApp Rx/receipt buttons are not rebuilt here (FF-5). | Plan role matrix; scope. |
| E-30 | (11-02) Billing tab = one PostgREST read (invoices with payments and invoice_refunds embedded, newest 50, RLS) opening the V2-10 invoice sheet; no new SQL function. | Plan lists no billing function; one call. |
| E-31 | (11-02) `[id]/loading.tsx` and each tab's `loading.tsx` draw a body-only skeleton (`data-route-skeleton="patient-tab"`); the record's 404 decision stays in the layout above them. A `(record)` route group with a skeleton above the layout was tried and dropped: it would stream a 200 before the not-found decision (journey-09). `loading-states.spec.ts` now checks the tab skeleton. | 404 kept; the record itself has no gap under the layout to fill. |
| E-32 | (11-02) v1 files deleted as planned; the old service functions (`getPatientWithVersions`, `readPatientRecord`, `getPatientVisitHistory`) and `view_patient_record` stay (their specs use them; FF-6); the unused action `getPatientVisitHistory` is removed (guard manifest -1, +3 new actions). | Keep the commit scoped. |
| E-33 | (11-03) Migration is `000153_staff_lifecycle.sql` (E-9 shift). | Orchestrator numbering. |
| E-34 | (11-03) `transfer_ownership(p_tenant_id, p_membership_id, p_step_down, p_client_request_id)` names the target by membership id (as every staff command), locks the target then the owners (the change_member_role / remove_member order), re-reads the caller under the owner lock, and changes both rows in ONE UPDATE (one settings/schedule signal); the last-owner count is re-checked after the write. | Same lock order as the existing staff commands (no deadlock between them); one statement per D-7 and the one-signal rule. |
| E-35 | (11-03) The three commands write their audit rows directly (`staff.suspended`, `staff.reactivated`, `staff.owner_transferred`), as `remove_member` / `change_member_role` do, not through `private.log_command_audit`. No `p_expected_version`: memberships carry no row version; the status/role checks under the row lock are the stale-write guard (MEMBER_NOT_ACTIVE, MEMBER_NOT_SUSPENDED, TRANSFER_TARGET_INVALID). | Consistent with the staff commands of 000087/000090; no member can forge the actions. |
| E-36 | (11-03) `team_page` needs staff:invite (owner/admin, the Team page's audience); lists active and suspended members only (removed: not listed, so no email or last sign-in); email and last sign-in come from `private.team_member_auth` (DEFINER, EXECUTE authenticated, checks has_permission itself, only the clinic's non-removed members). | "no email of a removed member"; auth.users is unreadable to API roles. |
| E-37 | (11-03) Recent authentication (D-11) has ONE call site module for 11-04: `lib/auth/recent-auth-site.ts#recentAuthCheckpoint(site, level)` (passes today), awaited by `transferOwnershipAction` ("most-sensitive") and by `updateStaffMember` when the requested role is owner or admin ("sensitive"). 11-04 replaces its body with `requireRecentAuth`. | The executor brief: wire the call sites, do not build the mechanism. |
| E-38 | (11-03) Nav: "Collections" (`/billing/collections`, billing:view) primary for owner, admin, receptionist, bottomRank 7 (owner/admin BottomBar unchanged; the receptionist's fourth item). Settings entries follow the IA names and URLs: Team, Clinic, Schedules, Plan & billing, Integrations; "Invite staff" targets `/settings/team`. The settings layout adds a tab row (no call). | CTO 10-P4; IA §2 Settings list; D-15. |
| E-39 | (11-03) Old addresses are `next.config.ts` redirects with `permanent: true` (308): `/staff`, `/settings/billing`, `/settings/developer`; `/settings` -> `/settings/clinic` (307). The RUM screen word of `/settings/team` stays `staff` (closed list unchanged). Team and Schedules redirect a role without the permission to Today in their segment layout (above `loading.tsx`, as collections). | D-15; no RUM catalogue change; 307 kept on a full load. |
| E-40 | (11-03) The v1 staff page and its components (`staff-list`, `edit-staff-modal`, `invite-staff-form`) are deleted; "Change role" is a V2-06 dialog (name and role) over the existing `updateStaffMember`; medical credentials stay editable by the member (My Profile) and the owner (unchanged service). Invitations re-read the page once after a new invite (`reloadTeamPageAction`: the expiry is the database's); every other change applies the command's answer. | No v1 dialog on the rebuilt page; one action instead of revalidatePath. |
| E-41 | (11-03) Schedules page = every doctor's existing `DoctorAvailabilityCard` (weekly hours, slot length, schedule blocks through the existing commands); the card and the clinic form got aria-labels on their unlabeled checkbox, time and select controls (axe serious `label`, `select-name` on /settings/clinic). Not rebuilt on V2-06 parts (11-06 palette/v1 sweep). | 08 hand-off with the existing commands; axe clean at three widths. |
| E-42 | (11-03) Journey 2 grants the clinic's trial with the test helper `seedTenantSubscription` after `/clinic/new` lands on `/onboarding/billing` (the trial checkout is V2-13b). | The only missing UI step is out of this phase's scope. |
| E-43 | (11-CI) Collections stays primary (sidebar, rail, owner/admin/receptionist) but is never on the phone BottomBar (`onBottomBar: false` in `lib/nav/nav-for-role.ts`); on a phone it is in More. The receptionist's bar is Today, Schedule, Patients again (as before 11-03). | "Collections" (11 characters) has no whole word of at most 9 to caption it in a 72 px cell (`tests/design/design-review-09e.spec.ts`, M3 + label in name); the assertion is kept. A short caption needs a label change (IA wording): PO may choose one later. |
| E-44 | (11-CI) `redirectRefusedPage(err)` in `lib/auth/page.ts` for the register pages' permission catch (patients, visits, referrals, collections, reports): locked clinic -> its locked page; missing session, Auth unavailable and ended membership rethrown to `withPageAuth`; only a plain refusal -> Today. | 11-01 / 10-05 folded every error into `redirect("/today")`, so a removed member on a client navigation got Today instead of `MembershipEnded` (`active-clinic-removed-db.spec.ts`). |
| E-45 | (11-CI) Profile components that catch a thrown action (`edit-patient-sheet.tsx`, `documents-tab.tsx` view/share) hand the error to `noteAppError` and show their own message only when it is not a skew. | The 11-02 sheet swallowed the unknown-Server-Action error, so the shell's skew notice never showed (`pwa/06-update` @golden skew). |
| E-46 | (11-CI) L1-R5: the profile's AI-objection card copy moved into the existing AI-02 labelled file `components/clinical/ai-objection-field.tsx` (exported constants); wording aligned with registration ("AI-assisted features"). No rule, file-set or allowlist change. | Compliant wording over a waiver (AI_STRATEGY §5.3). |
| E-47 | (11-04) Migration is `000154_session_policy_auth_events.sql` (E-9 shift). The plan's `my_last_sign_in()` is `public.my_account_security()` (DEFINER, own row only): last sign-in AND the newest verified TOTP factor (id, since) in one call, so Profile > Security is 1 call after the session (lane row 1/1); `public.my_totp_enrolled()` (boolean) is the gate's own fact. | One call per screen (09E budgets); the factor id is needed to turn TOTP off. |
| E-48 | (11-04) "Recent" for a TOTP user = aal2 AND a `totp` amr entry at most 10 min old (not aal2 alone, which would last the whole session); a TOTP user cannot re-auth with the password (it would lower the session to aal1). Users without a factor: `password` amr at most 10 min; an emailed code never counts. 30 s clock skew tolerated. | AUTH §3.5 "aal2, or a fresh TOTP challenge for the action"; a recent-auth gate must be recent. |
| E-49 | (11-04) Re-auth runs in a server action (`reauthenticateAction`): TOTP through the cookie client's `mfa.challengeAndVerify` (same session, aal2); password through `signInWithPassword` on the cookie client (new session in the cookies) and the replaced session is ended at GoTrue by its own access token (`/logout?scope=local`), so no orphan session stays live. | One server path, events written server-side. GoTrue's per-IP sign-in limit then counts the app server's IP for re-auth (FF-11). |
| E-50 | (11-04) The `auth.email_changed` audit is the `ops.auth_events` row (D-10's auth audit store): `log_audit` reserves the `auth.` prefix for the system path. The two email-change codes are verified on a cookie-less client (`createPublicClient`) whose new emailed-code session is ended at once; this device keeps its password session (refreshed so its claims carry the new address). | No `audit_logs` allowlist change; the device is not turned into a 10-minute mailbox session (03-13a). |
| E-51 | (11-04) `lib/auth/recent-auth-site.ts` (E-37) is folded into `lib/auth/recent-auth.ts` (`requireRecentAuth(action, level)`); the D-11 list is `RECENT_AUTH_ACTIONS` in `lib/auth/sensitive-actions.ts` (+ `account.email_change`, `account.mfa_unenrol`); every listed entry has a runtime case in `tests/auth/recent-auth-db.spec.ts`. Refusal: fixed text per method (`RECENT_AUTH_MESSAGES`) + reason `RECENT_AUTH_REQUIRED` in each action's own result shape (AppError, `{ success, error }`, the route's 403 JSON, the account actions' `code`); `useRecentAuth().guarded(call)` opens the dialog and retries once. | One list, one gate, one dialog. |
| E-52 | (11-04) The owner TOTP prompt is a non-blocking notice in the shell (`components/shell/totp-prompt.tsx`): `recordSignInAction` answers `promptTotp` (owner of an active clinic, no verified factor, not dismissed in 30 days via user metadata `totp_prompt_dismissed_at`) and the login page sets a sessionStorage flag (cleared by every sign-out's purge). Not a separate "after onboarding" prompt: the next sign-in shows it. | A blocking step would change every owner sign-in in every e2e spec; sessionStorage holds a boolean, no PHI. |
| E-53 | (11-04) Account actions (`features/auth/security-actions.ts`) are guard kind `member` (`resolveServiceContext()` with no permission, `billing` access through a typed constant), the two D-11 ones with `{ sensitive }` (three fresh checks) then `requireRecentAuth`; `recordSignInAction` / `dismissTotpPromptAction` are kind `authenticated` (session only: a user of several clinics or none signs in too). Leg-3 positive controls exempted for the four that need secrets (reasons in the manifest). | Matches the guard engine's categories without a new kind. |
| E-54 | (11-04) `log_auth_event(p_user_id, ...)` takes the user id and refuses any id but `auth.uid()` (the plan's "refuses another user's id"); a clinic is stored only for the caller's active membership, else NULL. Caps: 200,000 rows (count bounded by the cap) and 50 events per user per rolling day; the rest increments `ops.auth_events_overflow` per UTC day. UA class closed shape `Browser on OS` (`lib/auth/ua-class.ts`), no IP. | A signed-in user cannot fill the table; FT-07 within Free. |
| E-55 | (11-04) Proxy: a token WITHOUT `sess_iat` is not ended (minted before 000154; the hook refuses its next refresh, at most one 15-min token later). Hook: a session row it cannot find keeps the 000030 behaviour (no claim). | No mass sign-out at deploy. |
| E-56 | (11-04) PHI cover on `visibilitychange` = `document.documentElement.style.visibility = hidden` set synchronously (restored on return), not a React overlay (a state update may paint after the OS snapshot). Idle screens: `/consultation/*` (the Rx editor is inside it) and `/patients/<uuid>*`. | PWA R14. |
| E-57 | (11-04) `components/patients/dpdp-export-actions.tsx` touched for the re-auth dialog, so its v1 bits went too (raw palette, `alert()` -> toast). | Touched-file rule. |
| E-58 | (11-05) Journey 10 (D-14): the "fake" provider is the existing `sink` (`MESSAGING_PROVIDER=sink` on the e2e server: records a send as one log line, no network); the delivery report goes to `/api/webhooks/messaging/msg91` (the only provider the route accepts) with a synthetic placeholder secret `LOCAL_MSG91_WEBHOOK_SECRET` added to the e2e server env (the app-server guard refuses any other value). No staff screen shows a message's delivery status today, so the journey reads `communication_queue` (status, provider id, `metadata.delivered_at`) and the DLR audit row. | D-14 without a new screen (a status column in the Schedule needs `schedule_range`, i.e. SQL); V2-12 messaging governance owns that screen (FF-14). |
| E-59 | (11-05) Public pages share server-safe parts (`components/public/public-page.tsx`: frame, card, state card, ClinicHeader, Call clinic `tel:` link, detail list; V2-06 tokens, no client module). `/r` and `/reports/view` are `force-dynamic` explicitly; `/reschedule/[token]` is now a server page (dynamic; a malformed token refused with no call) over a client view (`components/public/reschedule-view.tsx`) on the unchanged route. Every state card carries `data-public-state`. | One look for every public state; 320 px first; no-store kept by construction. |
| E-60 | (11-05) Fields per state unchanged except: `/reports/view` ok shows the clinic's phone as "Call clinic" (clinic contact already in the resolve answer, not PHI) and revoked/expired show it as a link instead of text; `/r` "not found" (an unknown token) is titled "Link not found" (before: "Link Expired"). Reschedule refusals carry no Call clinic: the route's refusals return no clinic data and are not widened. | Plan: "Call clinic" link; no PHI added (field list in the 11-05 section). |
| E-61 | (11-05) "Check for updates" is one hook (`components/shell/use-update-check.ts`) used by the More sheet, the user menu and Profile > App; copy unchanged ("You're on the latest version"). The user-menu item shows at every width (a width-hidden item would stay in the menu's arrow-key order); `user-menu-keyboard.spec.ts` order updated. | One behaviour, three entries. |
| E-62 | (11-05) HEAD had two ENFORCED ui-policy findings from 11-04 (CI static red): `mono-font` (the TOTP key in `security-view.tsx`) -> `tabular-nums tracking-wide`; `signout-guard` (`features/auth/security.ts` fetch of `/auth/v1/logout`) -> `endSessionByToken` moved to `features/auth/service.ts` (server-only, exempt by name; same body). No rule changed. | Static lane green; smallest change. |
| E-63 | (11-merge) Migration overlap check after merging feature/v2 (12A 000160-000164, 12B 000165-000169): every function, view, trigger, policy, altered table, grant and closed list a V2-11 migration and a 00016x migration both create or replace. One overlap: `ops.cleanup()` (V2-11 11-04 vs 000160/000164). First resolved as a separate `000170_reconcile_11_after_12.sql` (merge commit 02af0db6); superseded by E-69: after the renumbering 000174 itself replaces `ops.cleanup()` from the 000164 body plus the auth-events block, and the reconcile file is gone. Reverse check (V2-11's CREATE OR REPLACE bodies against the latest definitions after 000169): `public.today_board` (000170), `private.log_command_audit` (000172), `private.session_age_token_hook` and `ops.cleanup` (000174); no 16x migration replaces the first three, so only `ops.cleanup` needed the 16x body. | Final state equal to feature/v2 + V2-11 changes. |
| E-64 | (11-merge) The merge commit first shifted V2-13's numbers in `13-PLAN.md` by one (for the reconcile 000170); per the orchestrator that edit is reverted (315926f5, 13-PLAN equals feature/v2) and the coordinator told V2-13 to shift on its own branch; after E-69 V2-11 uses 000170-000175. | Avoids a conflict with the V2-13 branch. |
| E-65 | (11-merge) 12A-03's reminder opt-in card (`ReminderConsentControl`, `data-patient-reminder-consent`) was added to the deleted v1 `patient-detail-view.tsx`; ported to the 11-02 Consent tab (`consent-tab.tsx`), v1 view stays deleted; `reminder-consent.spec.ts` opens the tab by the record's tab link (was the v1 "Consent & Privacy" button). | Keep both sides' behaviour; 11-02 owns the record. |
| E-66 | (11-merge) 12A/12B actions merged without `revalidatePath` (E-23 holds): `recordReminderConsent` (the control applies its own answer) and 12B's consult `setPatientAiObjection` (its toggle already calls `router.refresh()`). 11's `getPatientVisitHistory` removal kept. `profile-service` drops the `actorType !== "api_key"` test (12A-05 removed the API-key ServiceContext). `features/staff/schema.ts` `z.record(z.string(), z.number())` (zod 4 from 12A-01). | Smallest change that typechecks and keeps both intents. |
| E-67 | (11-fix-2) D-11 "API keys and webhooks" also covers 12A's two new entry points, so `setApiEnabled` (`api_keys.switch`) and `rotateWebhookSecret` (`webhooks.rotate_secret`) join `RECENT_AUTH_ACTIONS` (level sensitive) with `requireRecentAuth` and the dialog (`guarded`) on the developer page; 12B FF-1: `setAiOptIn` (`ai.opt_in`, sensitive) likewise, refusal `{ ok: false, message, code: "recent_auth_required" }` (the shape `recentAuthRefusal` reads), dialog on `/settings/ai`. A case each in `recent-auth-db.spec.ts`. | One list, one gate; the D-11 wording names the class, not the old entry points. |
| E-68 | (11-merge) `migration-immutability.mjs --against origin/feature/v2` (CI static) failed on 000150-000154 ("not above the highest on origin/feature/v2 (169)"); raised to the orchestrator; resolved by E-69. | A hosted `db push` would also refuse out-of-order files. |
| E-69 | (11-merge, CTO decision via the orchestrator) V2-11's migrations renumbered with `git mv` above feature/v2's highest: 000150 -> 000170, 000151 -> 000171, 000152 -> 000172, 000153 -> 000173, 000154 -> 000174 (never applied to a hosted database); in-file and code/test comment numbers updated; the reconcile folded into 000174 (E-63); 000175 reserved for V2-11 review fixes; 13-PLAN untouched (V2-13 shifts on its own branch). | Passes the migration-immutability gate; staging applies them in order after 000169. |
| E-70 | (11-06) D-17 codemod `scripts/ui/palette-codemod.mjs`: a family table (neutral slate/gray/zinc/neutral/stone; success emerald/green/teal/lime; warning amber/yellow/orange; danger red/rose/pink; accent blue/indigo; info sky/cyan; accent-2 purple/violet/fuchsia) x property group (bg, text, border, ring, shadow) x shade, in the script header; light status borders (50-300) map to `<status>-border/30` (the semantic border is the 600 solid), `black` backdrops to `scrim` (its own alpha), purple categories to the brass `accent-2`; px-font in the same table (9/10/11 px -> `text-caption`, the approved 11 px minimum). Unmapped hits exit 1; idempotent; `tests/ci/palette-codemod.spec.ts`. | One reviewable table instead of 1,338 hand edits; families keep meaning (paid = success, error = danger). |
| E-71 | (11-06) `window-dialog` false positives were local functions named `confirm` (`security-view.tsx`, `reschedule-view.tsx`, `lib/live/live-core.ts`): renamed (`confirmEmailChange`, `confirmReschedule`, `confirmLive`); the rule is unchanged. Real sites: consult WhatsApp `alert()` -> `notify.error`; webhook delete `window.confirm` -> AlertDialog ("Delete webhook endpoint?", Keep / Delete). | Behaviour-free; the rule stays strict. |
| E-72 | (11-06, FF-4, FF-7, FF-13) Close-loop dialog rebuilt on Dialog + Field/Input/Textarea/Button/Alert; create-referral, the notification drawer and the webhook delivery-logs drawer: their hand-rolled overlay shells replaced by Dialog / Sheet (focus trap, Escape, scrim, named by DialogTitle), the forms inside only token-swept; the four developer modals (create key, reveal secret, revoke key, create webhook) on Dialog directly, so the re-auth dialog opens over a plain Radix Dialog (FF-13); the v1 `Modal` adapter then had no importer and is deleted with its gallery group and its two design-spec cases. `components/queue/checkout-drawer.tsx` (V2-10-owned, its waiver) keeps its shell; its backdrop got `aria-hidden`. | Every remaining overlay is a V2-06 primitive; scoped to the shells to keep behaviour. |
| E-73 | (11-06, X-4) jsx-a11y recommended rules at `error`; 39 violations fixed: `autoFocus` (7) -> dialogs rely on Radix initial focus, page fields use `lib/ui/focus-on-mount.ts` (stable ref, same focus on mount); unassociated labels (24) -> `htmlFor`/`id`, group captions -> `<p>` + `role="group"`; clickable divs (3) -> buttons; `CardTitle` renders its children explicitly. `label-has-associated-control` gets `depth: 3` (card labels hold their text one level deeper); `no-explicit-any` stays `warn`. | X-4 as accepted; no behaviour change. |
| E-74 | (11-06) Orphans (`node scripts/ui/v1-orphans.mjs`, import graph from every app/ file and the root entries, dynamic imports included): 4 at HEAD + `components/ui/modal.tsx` after E-72; all 5 deleted (importer count 0, app and tests). The v1 legacy props of `Button` (96 importers), `Field` (38), `Badge` (18), `PhoneInput` (4) stay: still used (plan: "once unused"); `components/ui/select.tsx` (unused) deleted. `--check` exits 1 on any orphan. | Generated list, reviewable; FF-16 for the props. |
| E-75 | (11-06) Every ui-policy rule `enforce` (ai-sdk-import too, 0 findings); baseline rewritten with all counts 0; the PASS line reads "0 enforced findings" when no report rule remains. `use-notifications.ts` React Compiler waiver removed (first load applied in promise callbacks; `loading` set by the category event). | M5 "every guard blocks"; X-2 bundle budgets stay report-only. |
| E-76 | (11-06) Screenshots: the g3 list (31 screens) at 360/820/1280 with the existing `screenshot-set.spec.ts` (1180 skipped), before (HEAD build) and after; copied as 64-colour palette PNG with `sharp` (already in node_modules via next, no new dependency) to `evidence/11-06/screens/{before,after}`; the overwritten 06-08 files restored (`git checkout` + `git clean` of that directory). | Small set, plan widths. |
| E-77 | (11-07, HIGH-1/HIGH-2) `private.recent_auth_ok(level)` (000175) repeats `lib/auth/recent-auth-rules.ts` on the JWT the database sees (`auth.jwt()` amr/aal, `session_is_live` for most-sensitive); the factor's enrolment time is `auth.mfa_factors.created_at`, because GoTrue v2.197 moves `updated_at` (and `last_challenged_at`) on every challenge (probed on the local stack: enrol 02:44:47, verify `u=02:44:49`, re-verify `u=02:45:20`). Rule as built: a factor enrolled < 24 h ago counts only when the session holds a `password` amr no older than 600 s before the enrolment (a later password, e.g. the next sign-in, also counts); enrolment itself needs a fresh password (start and verify), so the owner's own enrolment always satisfies it. | "within 600 s before the verification" read literally would refuse the owner's next sign-in for 24 h; the security intent (an unattended session enrols nothing useful) holds with ">= enrolment - 600". **Superseded (11-07b, E-91):** no 24-hour escape; the factor counts only with a `password` amr at or after `factor.created_at - 600 s` at any factor age (any later sign-in satisfies it). |
| E-78 | (11-07, HIGH-1) Key and webhook creation through definer commands `api_key_create` / `webhook_subscription_create` (clinic:manage on the active full clinic, recent auth, the existing BEFORE INSERT guard still runs); the webhook secret is generated in SQL and returned once; both write their audit row (same action and metadata as the app wrote, origin only) so the app's `recordAudit` after the insert is gone; `authenticated` loses INSERT on both tables, the two INSERT policies are dropped, and UPDATE of a webhook's `endpoint_url` / `event_types` is revoked too (no app path writes them; redirecting an endpoint equals creating one). API-key revoke (UPDATE revoked_at), webhook delete and `is_active` keep their RLS paths (they only disable). | The direct PostgREST bypass closed without re-implementing the guard trigger; the remaining member writes cannot add an endpoint or a key. |
| E-79 | (11-07, L-2) Demotion: the app gate is in `settingsService.updateStaffMember` after the target row is read and BEFORE the profile update (a refusal writes nothing); removal: `removeStaff` reads the target's role under RLS (`targetIsOwnerOrAdmin`) and gates owner/admin targets; `change_member_role` / `remove_member` repeat it in SQL. A database RECENT_AUTH_REQUIRED (a token aged between the two checks) is answered through `recentAuthRefusalAfterDb` (re-runs the app gate for the dialog's step). `RECENT_AUTH_REQUIRED` is in `lib/db/errors.ts` (FORBIDDEN). The Team page's remove dialog is `guarded()`. | Same refusal shape as every D-11 action; no half-applied edit. |
| E-80 | (11-07, HIGH-2) TOTP enrolment is the D-11 entry `account.mfa_enrol` (sensitive list and recent-auth list): `startTotpEnrolmentAction` and `verifyTotpEnrolmentAction`, both `requireRecentAuth("sensitive")` (= the password within 10 minutes for a user without a factor); the security view's start/verify are `guarded()`. | Verify too, so the password is within 10 minutes of the enrolment the 24-hour rule reads. |
| E-81 | (11-07, MEDIUM-1) Limiter scope `session` (key = the JWT `session_id`, derived by `rate_limit_hit`; a token without one is refused); policies `auth.reauth.session` 10 / 600 s and `auth.reauth.user` 20 / 600 s, both `closed`, both hit on every `reauthenticate` and `confirmEmailChange` attempt before GoTrue is asked. | One member looping wrong passwords spends only their own buckets, never GoTrue's per-address bucket for everyone; a lost session cannot lock its user out entirely (the user bucket is twice the session one). |
| E-82 | (11-07, MEDIUM-3) `log_auth_event`: one hit of the internal policy `auth.event.user` (10 a minute per user; past it nothing is written, not even overflow); the table cap reads `ops.auth_events_count` (singleton, statement triggers on INSERT/DELETE/TRUNCATE, SECURITY DEFINER because GoTrue's user deletion cascades into `ops.auth_events` as `supabase_auth_admin`, which has no USAGE on ops: found by the Vitest teardown, `permission denied for schema ops`); rows carry `source = 'app'` (CHECK app/auth). | Bounded per-call cost; the user can still write only their own history (EXECUTE stays, per triage). |
| E-83 | (11-07, CI 46326048421) Public specs: one synthetic client address per test (`test.use(PER_TEST_ADDRESS)`, `x-forwarded-for` = `uniqueSyntheticIp()`) and a new one before each visit of a state loop (8 states x 4 widths = 32 visits > 30/min). Verified first: `clientIp` (lib/rate-limit/limit.ts) takes the first `x-forwarded-for` entry, then `x-real-ip`; production is Vercel (TARGET_ARCHITECTURE), whose request-headers doc says it overwrites `X-Forwarded-For` and does not forward external IPs "to prevent IP spoofing" (a custom XFF only through an Enterprise trusted proxy), so a client cannot choose its bucket there; the local e2e server is not behind Vercel. No production limit changed; `security/public-token-rate-limit.spec.ts` keeps the 429 case. | Test isolation the limiter design allows; the spoofing question is a deployment property, recorded for the PO (11-P3 extension). |
| E-84 | (11-07) D-11 e2e (scribe opt-in, developer keys/webhooks): each test signs the tenant-A owner in on a device of its own (`tests/e2e/support/reauth.ts` `staleDevice`: its amr moved 11 minutes back in the local DB, its access token marked expired so the proxy refreshes it) and completes the re-auth dialog with `completePasswordReauth` (asserts the dialog and its password step). | The shared owner storage state must not be used: a password re-auth ends the replaced session, which would sign out every later spec sharing it; and a lane younger than 10 minutes would never show the dialog. |
| E-85 | (11-07, A L-4) Idle sign-out: target plain `/login`; the email goes to this tab's `sessionStorage` (`clinicos.idle.loginEmail`) AFTER the purge (the purge clears sessionStorage), the login page reads it once and removes it. | No email in history, access logs or RUM. |
| E-86 | (11-07, I M-1) `createReferral` revalidates nothing (a revalidatePath in an action re-renders the caller's page: the record wrote a second `patient.view`); `closeReferralLoop` / `acknowledgeReferral` keep `/referrals` (the register); the notification read marks revalidate nothing (the bell updates optimistically). The record shows no referral, so no client cache change was needed. | e2e counts `patient.view` = 1 after issuing from the record. |
| E-87 | (11-07) FF-15 folded (the consult toggle calls `setPatientAiObjectionAction`; the 12B action, its guard-manifest and valid-inputs rows removed); FF-16 `text-h3` -> `text-title-3`; FF-17 `view_patient_record` dropped (grep of app, features, lib, components, tests, supabase/tests: only review_fixes_09e.test.sql, whose 13 cases became one `hasnt_function`); I L-6 `reloadPatientProfile` -> `reloadPatientAllergies` (answers the list only); I L-4 the Settings tab "AI (Preview)" for the owner (`AI_SETTINGS_TITLE`, the reviewed AI-02 label: L1-R5 refuses a bare "AI" in layout copy). | Cheap folds; no gate weakened. |
| E-88 | (11-07, CI) `rx-type-after-diagnosis` taps the diagnosis tile wherever the consult shows it (Likely / Your recent / Quick): on the phone projects (after desktop's journey 6 seeded signed Viral Fever history for the run's doctor) `quickChipsBesideLearned` removes the quick chip, as journey 6 shows. | Root cause: lane state, not the device. |
| E-89 | (11-07, I L-3) Visits register cursor links carry `from=<preset>`; Previous to page 1 restores that preset (no Dates chip). | Minimal; the URL stays the filter's source of truth. |
| E-90 | (11-07b, CTO) 000175 is not merged and was never applied to a shared database, so it is EDITED in place (recent_auth_ok body; section 6 appended: CREATE OR REPLACE of `invite_staff`, `resend_invitation`, `suspend_member`, `reactivate_member` from their latest bodies via `pg_get_functiondef`, the webhook re-enable trigger); no 000176. | CTO decision for this task; migration-immutability still passes (000175 is above the base). |
| E-91 | (11-07b, HIGH-2 residual) The 24-hour escape is dropped in `recentAuthVerdict` and `private.recent_auth_ok`. A TOTP user whose session's newest `password` amr is older than `factor.created_at - 600 s` gets a third refusal step `password_totp` ("Enter your password and a code from your authenticator app to continue."); the re-auth dialog shows the password and the code fields together; `reauthenticate` (method `password_totp`) signs in with the password (the old session ends, as for `password`), then verifies the code on the NEW session (aal2, both amr fresh) and writes two `auth.reauthenticated` rows (password/aal1, totp/aal2). The password alone stays refused for a TOTP user. A wrong code leaves the new aal1 session (its next refusal asks for the code only). | One dialog, one retry, the same shape as the other steps; the code alone can never satisfy a session that never proved the password after the enrolment. |
| E-92 | (11-07b, HIGH-1 re-check) `staff.invite` (when: owner or admin role) and `staff.invite.resend` (when: owner or admin invitation) are D-11 entries. inviteStaff gates `role === "admin"` in the app (its schema has no `owner`) after the owner-only check and BEFORE the limiter; `invite_staff` gates `owner`/`admin` in SQL after the owner check (the dedupe path is behind it too). resendInvite reads the invitation's role under RLS (`invitations_select`: staff:invite members) and gates owner/admin before the limiter; `resend_invitation` repeats it. A database RECENT_AUTH_REQUIRED goes through `recentAuthRefusalAfterDb`. Revoke stays free (it only removes). | Resend re-issues a role-granting link (new token_version, new expiry), so it is gated like the invite. |
| E-93 | (11-07b, MEDIUM) `staff.suspend` / `staff.reactivate` (when: owner or admin target) are gated by the database command only: `suspend_member` / `reactivate_member` call `assert_recent_auth('sensitive')` after the lock and the owner-only check (the refusal rolls back the command claim too); the action maps it through `recentAuthRefusalAfterDb`; the Team status dialog is `guarded()`. No app pre-read of the target's role: it would add one call to every suspension and break the `save.O.suspend` ceiling (5 calls / depth 4, ceilings are never raised). `recent-auth-db.spec.ts` allows exactly that one RPC for these two entries and asserts the target's status unchanged. | Same refusal and dialog as removal, without a new round trip on the common (staff) path. |
| E-94 | (11-07b, LOW) Webhook re-enable: BEFORE UPDATE OF is_active trigger `private.webhook_subscriptions_reenable_guard` (DEFINER, `WHEN (NEW.is_active AND OLD.is_active IS DISTINCT FROM NEW.is_active)`, asks only when `auth.uid()` is set: service-role and user-less definer paths pass); the UPDATE(is_active) column grant stays so disabling is free. Chosen over a definer toggle + revoke because no app path writes `is_active` at all (grep of app/features/lib/components: none), so there is no action or UI to wire; the direct PostgREST path is the one this closes. | Smallest change that keeps "disable at once" for a member and needs no new command. |
| E-95 | (11-07b) GoTrue's MFA notices: the installed CLI v2.120.0 recognises `[auth.email.notification.mfa_factor_enrolled]` / `mfa_factor_unenrolled` (probe: a missing `content_path` is refused with `Invalid config for auth.email.notification.mfa_factor_enrolled.content_path: ENOENT`, an unknown section is silently ignored; after `npm run stack:recycle` the auth container has `GOTRUE_MAILER_NOTIFICATIONS_MFA_FACTOR_ENROLLED_ENABLED=true`). Enabled locally with code-free templates; six `auth-policy.json` rows (local/staging/production true, same subject and body), `check-auth-config` 41 -> 47. The app's own `factor_added` / `factor_removed` notice stays (an app-path enrolment now sends two emails; FF-20). Hosted: 11-P3. The send-email hook route drops these action types today (FF-19). | Announces a factor added on ANY path (the GoTrue `/factors` path is the attack path of HIGH-2). |
| E-96 | (11-07b, LOW) `scripts/perf/command-latency.ts`: the api_v1 setup signs the owner in again (`signInSeededUser`, a fresh password amr: the lane runs longer than 10 minutes before this block) and creates its keys through `api_key_create` (the direct INSERT is 42501 since 000175); `api_v1_set_enabled` uses the same fresh client. Local-only as before. | The script's own setup path, kept on the user client (no service-role write for keys). |
| E-97 | (CI 46374704518, e2e desktop-chrome 3/3) `referral-dialogs.spec.ts` "axe close loop at 360" color-contrast was a timing race, not a token failure: axe ran 100-180 ms after the second "Close loop" click (one fill, no wait), inside the Dialog's 200 ms `starting:opacity-0` fade, so the content was at about 0.9 opacity over the scrim (scanned #3675ce on #e7edf6 = 3.88:1; the settled tokens accent-fg #246bce on accent-subtle #eef5fd are 4.72:1; submit scanned #f1f2f4 on #3c79ce). Passed locally because the scan landed after the fade. Reproduced locally with CDP `Animation.setPlaybackRate(0.1)` (red: "axe issue referral at 360 ... color-contrast"); fix: `dialogAxeAtEveryWidth` calls the existing `settleAnimations` (tests/e2e/support/settle.ts) before each scan; green under the same probe. No UI change; axe rule and assertion unchanged. | Same root cause and helper as 06-02a / 09d; the fade is intended design. |

## Forward-fix items

- 11-00 FF-1 (low): `live_dropped` RUM count semantics, see "## 11-00", Forward-fix items.
- 11-03 FF-8 (low), FF-9 (low): see "## 11-03". FF-10 fixed in 11-CI fix pass 1.
- 11-01 FF-2 (medium): `visits_page` p95 over 80 ms on a 47-day range of 50,000 visits; FF-3, FF-4 (low): see "## 11-01".
- 11-04 FF-11 (low), FF-12 (low), FF-13 (low): see "## 11-04".
- 11-05 FF-14 (low): see "## 11-05".
- 11-merge FF-15 (low): two AI-objection server actions now exist (11-02 `setPatientAiObjectionAction` on the record, 12B `setPatientAiObjection` in the consult); fold the consult toggle onto the 11-02 command in 11-07.
- 11-06: FF-4, FF-7, FF-13 done (E-72); FF-6 kept (see "## 11-06"); new FF-16 (low), FF-17 (low): see "## 11-06".
- 11-07: FF-15, FF-16, FF-17 done (E-87). Backlog from the review triage: A L-1 (`patient_history_page` reads without an audit row; direct table SELECTs were already unaudited; V2-13 audit work), A L-3 (a suspended member's webhooks keep delivering; V2-12 webhook governance), A MEDIUM-1 second half (re-auth in the browser so GoTrue sees the client address; FF-11 stays open for it); FF-18 (low): the stale-session e2e devices (E-84) run in a plain context on the phone projects (no device emulation); fine for the D-11 flow, the phone layout of /settings/ai and /settings/integrations is covered by the a11y lanes.
- 11-07b: FF-19 (medium, hosted): `app/api/auth/send-email/route.ts` answers `mfa_factor_enrolled_notification` / `mfa_factor_unenrolled_notification` with "drop" (200, nothing sent), so on staging/production (send-email hook on) GoTrue's MFA notices are never delivered even after 11-P3 turns them on: add the two kinds (code-free, as `password_changed`) to the route and `lib/email/templates/auth.ts`. FF-20 (low): an app-path enrolment / removal sends the app's notice and GoTrue's; drop the app's `sendNotice(factor_added|factor_removed)` once FF-19 ships.

## 11-00 V2-10 carry-overs

Scope (E-4, orchestrator brief): A = PO action 10-P5 (the live client rejoins a channel that stays SUBSCRIBED but deaf); B = F-9 (today_board p95).

### A. 10-P5: deaf channel rejoin
- `lib/live/live-core.ts`: a heartbeat/visibility/wake check (not a join check, on a channel joined before it started, after a first confirmation) that finds a
  version the channel never delivered while SUBSCRIBED opens a 2 s grace (`DROP_GRACE_MS`); no frame at all in it = deaf: the badge stops saying Live and
  `deps.rejoin()` is asked. Backoff `REJOIN_MIN_GAP_MS` 30 s doubling to `REJOIN_MAX_GAP_MS` 300 s, reset by any signal; a still-deaf channel is retried on a
  later beat once the gap allows; never while the tab is hidden. Deafness clears on any frame or a new SUBSCRIBED (E-6).
- `lib/live/live-channel.ts` (new, pure): open / close / refreshAuth / rejoin; `realtime.setAuth()` before every subscribe (the 09E PR 2 N1 pattern), a join waits
  for the previous removal, frames/statuses of a non-current channel are ignored, one rejoin in flight (E-7). `lib/live/provider.tsx` wires it
  (`store.setRejoin`), behaviour otherwise unchanged (60 s close after hidden, refresh on visible/online, cleanup registry).
- Found during the e2e run and fixed before commit: the first build also treated the join's own check (seen starts at 0, so the first confirmation always
  "moves") as a drop and rejoined 2 s after every page load; `convergence.spec.ts` B-13 caught it (`no state call while hidden` Expected 0, Received 1, desktop
  and pixel-7) and B-12 (`one state read` Expected 1, Received 2). Fixed with `check(join)` / `canFindDeaf`; unit case added.
- Tests: `tests/live/live-channel.spec.ts` (new, 5 cases, fake realtime client + the real core and channel module): join applies the token first; deaf channel
  -> heartbeat finds schedule 1 -> no frame in the grace -> `remove:0, setAuth, subscribe:1` with the new token, badge not Live, old channel's late CLOSED
  ignored, new join Live, the new channel's signal applies (seen 2, one re-read), a frame on the removed channel ignored; a broadcast inside the grace = no
  rejoin; the join check's first confirmation = no rejoin; bounded (double rejoin runs once; deaf again inside the gap not rejoined, badge not Live; rejoined by a
  beat after the gap).
- e2e (E-8: the real rebalance case is not cheap): `tests/e2e/live/convergence.spec.ts` B-12 extended: after the beat converges the board, exactly one
  `phx_join` of `realtime:today:` follows (counted in `dropBroadcastFrames`, `tests/e2e/support/today-page.ts`), the badge returns to Live and no second board
  read; the state-read assertion admits the rejoin's own check (1..2).
- Fails-without (local edit, restored): `suspectDrop()` call commented out -> `tests/live/live-channel.spec.ts`: `Tests  2 failed | 2 passed (4)`,
  `AssertionError: expected +0 to be 1` (the recovery case and the bounded case). `if (canFindDeaf)` removed -> the join-check case red:
  `AssertionError: expected 1 to be +0`.

### B. F-9: today_board p95
- Measured (`npx tsx scripts/perf/command-latency.ts --out ...`, evidence `evidence/11-00/command-latency-{before,after}.json`, same VM, no recycle between):
  before (HEAD, 000143 body) `read: today_board p50 357.7 ms p95 412.9 ms p99 445.3 ms`; after 000150 `p50 160.7 ms p95 191.7 ms p99 212.1 ms`. 09E evidence:
  p95 143.5 (09E-06), 213.5 (09E-12), 188.2 (09E-13), 157.5 (H-1), 184.8 (09E-09); V2-10: 391.7 (10-05), 503.2 (10-06). Cause confirmed: the per-row
  `private.invoice_balance` call (SQL function with SET search_path, never inlined, the 000145 M-1 cause). Still over its 150 ms report-only target as in 09E.
- Fix: `supabase/migrations/000150_today_board_balance.sql` (E-9): today_board CREATE OR REPLACE from its 000143 body; the live invoices per board visit in CTE
  `inv` (DISTINCT ON, same order and filters), net paid in one aggregate `bal` (Σ payments - Σ refunds, `invoice_id IN (inv)`), joined. Signature, ACL,
  INVOKER, STABLE unchanged (schema snapshot: only today_board's body_md5 moved).
- Parity: `supabase/tests/database/today_board_balance.test.sql` (new, 9): every invoice part's `paid` equals `private.invoice_balance(id).net_paid` as text
  (owner and receptionist front mode 6/6, owner doctor mode 3/3, p_doctor_id 3/3, again after a new payment), exact values
  `1=0,2=400.00,3=1000.00,4=250.75,5=450.00,6=0.00` (no payment, one, three, paise, two part refunds, full refund; void and cancelled no invoice), doctor and
  nurse no invoice part. `today_board.test.sql` and `cancel_void_refund.test.sql` unchanged and green.
- schedule_range: not the same cause. Its last body is 000130 (09E) and reads no invoice; p95 was already 368.9 / 435.2 ms in 09E-12 / 09E-13 evidence and is
  351.7 (before) / 381.2 (after) here. Left as is (09E-accepted spread).
- E-10: `command-latency.ts` `refund_payment` passes `p_expected_version`: before `refund_payment: 105 of 105 calls failed (first: INPUT_INVALID)`, after
  `errors: 0`, `p50 16.9 ms p95 19.4 ms`.
- No latency ceiling touched.

### Registries
`app/api/ready/expected-migration.ts` 000145 -> 000150; `scripts/drift/schema-snapshot.txt` (`--write` 3086 lines, `--check` PASS); `npm run db:types` no diff;
`scripts/ci/assert-pgtap-report.mjs` FLOOR 10258 -> 10267 (10258 + today_board_balance 9) + REQUIRED_FILES; `scripts/ci/assert-vitest-report.mjs` REQUIRED_FILES
+ `tests/live/live-channel.spec.ts`. No action, route, command, grant or P0001 reason added.

### Commands run (counts from tool output)
- `npx supabase db reset --local`: exit 0.
- `npx supabase test db today_board_balance today_board cancel_void_refund`: first run `Failed 2/9` (my doctor-mode cases assumed the doctor role has
  billing:view; it does not; cases corrected), then `today_board_balance ... ok`, `today_board ... ok`, `cancel_void_refund ... ok` (140 tests over the 3 files).
- `npx vitest run tests/live tests/today tests/api/readiness-probe-db.spec.ts`: `Test Files 14 passed (14)`, `Tests 144 passed (144)`; after the join-check fix
  `npx vitest run tests/live/live-channel.spec.ts tests/live/live-core.spec.ts`: `Tests 51 passed (51)`.
- `npm run typecheck`: clean. `npx eslint .`: `0 errors, 381 warnings` (none in changed files). `npm run inventory`: exit 0, `flagged: 0`.
  `npm run ci:ui-policy`: PASS.
- `npm run e2e:build` then `npx playwright test tests/e2e/live tests/e2e/today/today-live.spec.ts tests/e2e/schedule/schedule-live.spec.ts --project=desktop-chrome
  --project=pixel-7 --project=iphone-15 --retries=0`: first build `3 failed, 56 passed` (the join-check defect above), after the fix `59 passed (6.0m)`.
- Same build: `npx playwright test tests/e2e/schedule/calendar.spec.ts tests/e2e/shell/bootstrap.spec.ts tests/e2e/shell/clinic-switcher.spec.ts
  tests/e2e/shell/back-resume-keyboard.spec.ts` (3 projects, `--retries=0`): `53 passed (4.4m)`, `5 skipped` (the specs' own project skips).

### Security-sensitive files
`supabase/migrations/000150_today_board_balance.sql` (an INVOKER read under RLS; no grant change), `supabase/tests/database/today_board_balance.test.sql`,
`lib/live/live-channel.ts` / `lib/live/provider.tsx` (the Realtime token is applied before every join, as before).

### Forward-fix items (11-00)
- FF-1 (low): `live_dropped` is still recorded for a join check's first confirmation and for a version learned across a reconnect (pre-existing metric
  semantics; the rejoin rule no longer uses those cases). Count only `canFindDeaf` checks when V2-14 reviews the RUM catalogue.

## 11-01 Registers

Scope: D-1, D-2. Every register pages in SQL with its filters in the URL (decisions E-11..E-20).

### Changes
- `supabase/migrations/000151_registers.sql` (E-9/E-11): `public.patients_page(p_tenant_id, p_q, p_filters, p_cursor, p_limit)` (patients:view),
  `public.visits_page(p_tenant_id, p_filters, p_cursor, p_limit)` (appointments:view; preset/start/end/doctor/status/specialty/search; metrics of the whole
  filter; versions of the same snapshot), `public.referrals_page(p_tenant_id, p_direction, p_filters, p_cursor, p_limit)` (consultations:view; tab counts,
  directory opt-in, inbound sender clinic via `referral_source_clinics`, history only with consent). All STABLE INVOKER, `search_path ''`,
  `plan_cache_mode = force_custom_plan`, EXECUTE authenticated only; NULL on another clinic / forged tenant / no session / bad input; limit capped at 100;
  counts capped at 1,000 (`total_capped`). Private IMMUTABLE helpers `register_cursor_ok`, `register_query`. Indexes: patients (tenant, created_at, id) live
  rows, visits (tenant, created_at, id), referrals (tenant, sent_at, id) and (target_tenant, sent_at, id).
- `features/registers/{schema,service}.ts` (new): URL filter specs, answer schemas, one rpc per page.
- Pages rebuilt server-side from the URL: `app/(dashboard)/patients/(list)/page.tsx`, `visits/page.tsx`, `referrals/page.tsx`; components rebuilt on
  `DataView` + `Pagination` + `SearchField` (200 ms) + `FilterBar`: `components/patients/patient-directory-table.tsx`,
  `components/visits/visits-register-view.tsx`, `components/referrals/referrals-register.tsx` (tabs as links `?dir=`, R-35 directory Switch, history in a
  V2-06 Dialog). `components/ui/pagination.tsx`: `totalCapped`.
- Deleted: `components/visits/read-only-encounter-modal.tsx` (E-16); `getClinicVisitsRegister` (service + action), `emptyVisitsRegister`, the v1 register
  types in `features/visits/schema.ts`; actions `getOutboundReferrals` / `getInboundReferrals` (E-20).
- New action `features/referrals/actions.ts#setReferralDirectoryListing` + service (E-19); `lib/auth/sensitive-actions.ts`
  `clinic_settings.referral_directory`; guard manifest (+1, -3).
- CSV export of the visits register (step 3): none exists today (grep `csv` in app/features/components: only billing collections) - nothing to keep at parity.

### Deviations
- Visits metrics exact over a range bounded to 366 days (E-14); referrals page stays open to patients:view with a notice (E-18); the encounter modal
  dropped for a profile link (E-16). Nav unchanged.

### Affected-test discovery (grep of the changed components/actions/routes in tests, scripts)
`tests/visits/clinic-visits-register.spec.ts` (rewritten on `readVisitsPage`), `tests/patients/phone-search.spec.ts` (mocked register case removed: the
SQL search is in pgTAP), `tests/security/guard-manifest.ts`, `tests/auth/sensitive-actions-db.spec.ts` (+1 case), `tests/e2e/perf/latency-*.ts`;
e2e on `/patients` with old selectors: `m0/register-patient`, `journeys/journey-03-register-patient`, `today/review-fixes-08-06a` ("Register patient"
link text), `shell/changed-elsewhere`, `shell/loading-states` (search field by role), `shell/back-resume-keyboard` (the run patient searched by name: the
directory pages at 50).

### Tests
- pgTAP `supabase/tests/database/registers.test.sql` (new, 68): grants and shape of the three reads and helpers; another clinic / forged tenant / no
  session / no membership NULL; clinic B never in A; role matrix (receptionist and admin: no diagnoses, no prescription, the bill; nurse: diagnoses only;
  doctor: diagnoses, prescription, only own visits' bills; referrals NULL for receptionist and admin); input refusals; limit 500 -> 100 rows; keyset walks
  (patients, visits, referrals), rows inserted between page reads (no duplicate, no skip), prev cursor; parity table against the old service's query
  (no filter, doctor, status, specialty, name, mobile digits, ABHA, combined); clinic days and presets; search never on allergies, diagnoses, reasons;
  capped total (1,005 patients -> 1000 + capped); metrics; versions; inbound sender clinic, consented history, tab counts, directory flag.
  First run `Failed 5/68` (test expectations: numeric text "300.00", JSON null vs SQL null x2, the same-instant row sorting by id, a digits query with
  a stray "98"), corrected, then `registers.test.sql .. ok`, `Result: PASS`.
- Vitest: `tests/visits/clinic-visits-register.spec.ts` (rewritten on `readVisitsPage`, + forged-context case), `tests/referrals/directory-listing.spec.ts`
  (new, 3), `tests/auth/sensitive-actions-db.spec.ts` (+ the directory action): `npx vitest run tests/visits/... tests/nav tests/staff/doctor-picker.spec.ts
  tests/referrals tests/security/review-fixes-app.spec.ts tests/api/readiness-probe-db.spec.ts tests/auth/sensitive-actions-db.spec.ts`: first
  `Tests 3 failed | 160 passed (163)` (the sensitive-actions spec lacked a case for the new listed action), after adding it `Tests 64 passed (64)` for that
  file; `directory-listing.spec.ts` `Tests 3 passed (3)`; `npx vitest run tests/security`: `Test Files 32 passed (32)`, `Tests 1544 passed (1544)`.
- e2e (new) `tests/e2e/registers/{patients,visits,referrals}.spec.ts` + `support.ts`: page 1 -> Next by cursor -> reload -> Back; filters/search in the
  URL surviving reload; Received tab; directory Switch (DB checked, reload); receptionist notice; axe 0 serious/critical at 360/820/1280 (desktop).
  First run `2 failed, 17 passed` (a strict getByText matching both DataView forms; clicks before hydration: pixel-7 Next and desktop tab after reload,
  the 09B-02b pattern) -> every goto/reload waits for the register root to hydrate (`awaitHydrated`); then `--repeat-each=2` on desktop-chrome, pixel-7,
  iphone-15 `--retries=0`: `30 passed (3.9m)`, `6 skipped` (axe cases on mobile projects).
- Existing e2e on the changed routes (11 files, 3 projects, `--retries=0`): `16 failed, 152 passed, 89 skipped` - all old selectors (the
  "Register Patient" link text, the old search placeholder, the run patient assumed on page 1 / the hidden table link at 360/820); fixed in the specs
  (listed above), rerun of the failing files: `24 passed (2.1m)`, `2 skipped`.
- Fails-without (High: cross-clinic read): `patients_page`'s `has_permission` check replaced by `IF false` inside the test's transaction (rolled back):
  `Failed tests: 7-8, 14`, e.g. `Failed test 7: "patients: the owner of B asking for clinic A gets NULL (another clinic)" have: {"rows": [], "total": 0,
  ...} want: NULL` (RLS still kept B's rows out: defence in depth). Restored; file green.
- Full pgTAP after the final 000151 (`npx supabase db reset --local` then `npx supabase test db`): `Files=90, Tests=10336`; the one failure is
  `supabase/tests/restore_drill_checks.sql` (outside `supabase/tests/database`, not in the CI scope of `scripts/test-pgtap.mjs`); the 89 database files
  = 10335 tests, the new FLOOR. After the metrics rewrite the register e2e on desktop-chrome: `15 passed (1.6m)`.
- `npm run typecheck` clean; `npx eslint .` `0 errors, 375 warnings` (381 before; none new in changed files); `npm run inventory` exit 0 `0 flagged`;
  `npm run ci:ui-policy` PASS (raw-palette 1763 vs baseline 3334; touched UI files 0 raw-palette, px-font, window-dialog hits).

### Lane rows (`npm run perf:latency -- --grep ...`, 300 ms; evidence `evidence/11-01/lane-rows-300ms.json`; `18 passed (7.1m)`)
| Row | Calls median/max | Depth median/max | ms median/max |
|---|---|---|---|
| in-app.R.patients (`@budget`) | 1 / 1 | 1 / 1 | 390 / 400 |
| in-app.R.patients-next (new) | 1 / 1 | 1 / 1 | 383 / 388 |
| in-app.R.visits | 1 / 1 (was ceiling 11) | 1 / 1 (was 3) | 405 / 432 |
| in-app.D.referrals (new) | 1 / 1 | 1 / 1 | 387 / 405 |
| search.R.patients (new, B-5) | 1 / 2 | 1 / 1 | 568 / 586 |
| full.R.patients | 4 / 4 | 3 / 3 | 611 / 881 |
| full.R.visits | 4 / 4 (was ceiling 14) | 3 / 3 (was 4) | 609 / 831 |
Ceilings merged for my rows only (script over the JSON, E-20 of 10-NOTES): in-app.R.visits 11/3 -> 1/1, full.R.visits 14/4 -> 4/3 (lowered),
in-app.R.patients-next 1/1, in-app.D.referrals 1/1, search.R.patients 2/1 (new). No row raised. `in-app.R.patient` / `in-app.D.patient` now start from
`/patients?q=<name>` (the directory pages); their numbers unchanged (10/2, 11/3).

### command-latency (`evidence/11-01/command-latency.json`, 20,000 patients / 50,000 visits)
Second run (after the single-pass metrics + covering index): `patients_page p95 19.2 ms`, `patients_page, name search p95 87.9 ms`, `visits_page (50,000
visits, 47 days) p95 111.3 ms`, `visits_page, 10 days + status p95 90.3 ms` (first run: 17.7 / 66.2 / 119.6 / 59.2; the same VM showed today_board 171.9
then 211.5 between the two runs). Patients pages meet < 80 ms; visits_page over a 47-day range does not (FF-2). The tool exits 1 as in earlier plans
(rows over target: today_board, schedule_range, reference_shard, ...).

### Forward-fix items (11-01)
- FF-2 (medium, perf): `visits_page` p95 ~110-120 ms on 50,000 visits across a 47-day range (metrics count the whole filter; 80 ms plan target);
  today / 7-day pages are the default. Options: capped metrics like the total (D-1), or a per-day aggregate. V2-14 perf pass.
- FF-3 (low): `features/referrals/service.ts` `getOutboundReferrals` / `getInboundReferrals` are used only by Vitest specs now (their actions are gone).
- FF-4 (low): `components/referrals/close-loop-modal.tsx` is still the v1 dialog (raw palette); the register passes it a minimal ReferralItem. 11-06.

### Security-sensitive files
`supabase/migrations/000151_registers.sql`, `supabase/tests/database/registers.test.sql`, `features/registers/service.ts`,
`features/referrals/{actions,service}.ts` (`setReferralDirectoryListing`), `lib/auth/sensitive-actions.ts`, `tests/security/guard-manifest.ts`.

### Registries
`app/api/ready/expected-migration.ts` 000150 -> 000151; schema snapshot `--write` 3100 lines, `--check` PASS; `npm run db:types` (+29 lines);
`scripts/ci/assert-pgtap-report.mjs` FLOOR 10267 -> 10335 (10267 + registers 68) + REQUIRED_FILES; `scripts/ci/assert-vitest-report.mjs` REQUIRED_FILES
+ `tests/referrals/directory-listing.spec.ts`; guard manifest -3 actions (+1); sensitive actions +1; no command, grant change on existing objects or P0001
reason added (`tests/helpers/command-catalog.ts`, `lib/db/errors.ts`, `grants.test.sql` untouched). New e2e files are under `tests/e2e/registers/`,
picked up by the desktop-chrome, pixel-7 and iphone-15 projects (`npm run e2e:pr`).

## 11-02 Patient profile

Scope: D-3, D-4, D-5; M4.6; the 08 (AI objection, profile/history), 09A (document void) and 09C (allergy editor, Rx hidden without prescriptions:edit)
hand-offs. Decisions E-21..E-32.

### Changes
- `supabase/migrations/000152_patient_profile.sql`: `patient_documents.voided_at/voided_by/void_reason` (+ CHECK all-or-none, reason 3-500; FK index);
  trigger `private.share_token_document_live` (no new link for a voided document, FOR SHARE); `public.patient_profile(p_tenant_id, p_patient_id,
  p_record_view)` (INVOKER, VOLATILE: the `patient.view` row in the same call when opening; identity, allergies and chronic conditions only with
  consultations:view, AI objection, latest treatment / data_sharing consents, counts per tab per permission, versions); `public.patient_history_page`
  (20 per page, keyset, filters type/doctor/from/to in clinic days, clinical parts per permission, doctors list, capped count; index visits
  (tenant, patient, created_at, id)); `public.patient_documents_page` (labs:view, keyset, the void shown with when/who/why; index); command
  `public.void_patient_document(p_tenant_id, p_document_id, p_reason, p_client_request_id)` (DEFINER, lock_timeout 2s, guard block, claim first, row
  lock, DOCUMENT_VOIDED, revokes every unrevoked link, audit `patient_document.void`); `private.log_command_audit` closed list + `patient_document.void`
  (000143 body, one line).
- Service/actions: `features/patients/profile-{schema,service,actions}.ts` (reads; `voidPatientDocumentAction` labs:edit; `setPatientAiObjectionAction`
  patients:edit; `reloadPatientProfile` patients:view). `features/patients/service.ts#updatePatient` (E-28). `revalidatePath` removed from
  `updatePatient`, `grantConsent`, `withdrawConsent`, `toggleGlobalConsent`, `uploadLabDocument` (E-23).
- Routes: `app/(dashboard)/patients/[id]/layout.tsx` (the one profile call, 404 decision, provider, header, `ChangedElsewhere`), `page.tsx` (Overview),
  `visits/`, `documents/`, `billing/`, `consent/` each with `page.tsx` + `loading.tsx`; `[id]/loading.tsx` now the tab-body skeleton (E-31).
- Components (new, V2-06 parts, 0 raw-palette): `components/patients/profile/{profile-context,profile-header,edit-patient-sheet,overview-tab,
  history-tab,documents-tab,billing-tab,consent-tab,tab-skeleton}.tsx`. `components/ui/tabs.tsx` TabLinks `prefetch` option (record tabs never
  prefetched).
- Deleted: `components/patients/{patient-detail-view,patient-visit-history,patient-lab-documents,edit-patient-modal}.tsx`,
  `app/(dashboard)/patients/[id]/consent-section.tsx`; action `getPatientVisitHistory`; the V2-11 React Compiler waiver of `patient-lab-documents.tsx`.
- Relabel (step 4): `grep -rniE "lab report|labs\b|Lab Reports" components app lib` after: only code identifiers (`labs:` permissions, `features/labs`
  imports, the storage category `"labs"`, a log event name); user-facing text changed: consult attachments "Upload document or radiograph", webhook
  list "documents", the record's tab "Documents". Nav had no "Labs" entry (unchanged).
- Rx hidden for roles without prescriptions:edit: the history's prescription PDF button (E-29).

### Deviations
- E-22 (view row in the same call, not `after()`), E-24 (allergies only for clinical roles), E-29 (WhatsApp share buttons not rebuilt in the history),
  E-30 (billing tab without a SQL function), E-31 (tab skeletons; no skeleton above the layout).

### Affected-test discovery (grep of the deleted/changed components, actions and routes in tests, scripts)
`tests/auth/page-revoked-session.spec.ts`, `tests/subscriptions/locked-redirects.spec.ts` (imported the record page: now the Visits tab page),
`tests/security/guard-manifest.ts` (+3, -1), `tests/security/guard/valid-inputs.ts` (+1), `scripts/ci/react-compiler-waivers.json`, `scripts/ci/
assert-pgtap-report.mjs`, `scripts/ci/assert-vitest-report.mjs`, `supabase/tests/database/definer_functions.test.sql` (2 functions classified);
e2e on the record: `a11y/lab-reports-screens`, `a11y/v2-01-screens` (DPDP export on the Consent tab), `consult/upload`, `pwa/06-update` (labels; the
SW-update project, not run here), `schedule/schedule` ("Book visit"), `shell/loading-states` (the tab skeleton case), `shell/clinic-zone-hydration`,
`shell/design-review-09e`, `shell/nav-per-role` (tab routes listed), `shell/clinic-switcher` (11-01 leftover: DataView renders the row twice; visible
filter), `perf/latency-{budgets,pages}.ts`.

### Tests
- pgTAP `supabase/tests/database/patient_profile.test.sql` (new, 67): shape and grants; another clinic / forged tenant / B's patient / deleted / no
  session NULL; role matrix (receptionist/admin no allergies, notes, diagnoses, documents; nurse diagnoses, no Rx; doctor Rx lines and only own visit's
  bill; counts per permission); latest consent; patient.view once with the flag, none without; history filters, refusals, keyset, doctors; documents
  per labs:view; void refusals (blank/NULL reason, another clinic, not the session's clinic, no labs:edit), links revoked (resolve answers "revoked",
  another document's link still opens), replay (one audit row), second void DOCUMENT_VOIDED, row and file path kept, no new link, audit metadata without
  the reason, the page shows reason and who. Runs: first `Failed 3/66` (least() ignoring NULL counts; a same-statement audit count), fixed, then
  `patient_profile.test.sql .. ok` `Tests=67`. Full pgTAP after the migration: `Files=91, Tests=10403`, failures `definer_functions` 1-2 (the two new
  definer functions unclassified) and `fk_indexes` 2 (voided_by FK index) plus the known `restore_drill_checks.sql` (outside CI scope); fixed, then
  `definer_functions .. ok`, `fk_indexes .. ok`, `patient_profile .. ok` (`Tests=177`). FLOOR 10335 -> 10402.
- Fails-without (High: share link of a voided document still opens): `void_patient_document` re-created inside the test transaction without the
  token UPDATE (`v_revoked := 0`), file run: `Failed 3/67`, `Failed test 57: "after the void, every link of the document answers revoked (resource_id
  and document_id forms)" have: ok,ok want: revoked,revoked` (also 56 `have: 0 want: 2`, 64 the audit count). Restored; file green.
- Vitest `tests/patients/patient-profile-db.spec.ts` (new, 6): command catalog; void (validation, FORBIDDEN, replay, DOCUMENT_VOIDED, one audit row,
  link revoked); one view row per opening, none per tab, clinical fields per role; another clinic missing/null; history row without clinical parts for
  the receptionist; AI objection set by a nurse, nurse clear FORBIDDEN, receptionist clears. First run `1 failed | 5 passed` (my UI/test assumed
  "doctor or owner" clears; the database rule is doctor, receptionist, practising owner: E-27), then `Tests 6 passed (6)`.
- Affected Vitest (`tests/patients tests/labs tests/security tests/auth/page-revoked-session.spec.ts tests/subscriptions/locked-redirects.spec.ts
  tests/audit tests/ci tests/consultation tests/dpdp tests/compliance tests/messaging/tokenized-sharing.spec.ts tests/authz
  tests/api/readiness-probe-db.spec.ts tests/db`): `Test Files 1 failed | 125 passed (126)`, `Tests 2 failed | 3028 passed (3030)`: guard-actions leg 3 /
  3b positive control for `setPatientAiObjectionAction` (generic inputs had no boolean); valid input added, `tests/security/guard-actions.spec.ts`:
  `Tests 725 passed (725)`.
- e2e new `tests/e2e/patients/profile.spec.ts` (`@golden` record journey + axe per tab at 360/820/1280 on desktop): desktop-chrome + pixel-7 `11 passed`
  (`1 skipped`: axe on pixel-7), iphone-15 `9 passed` (incl. setup), all `--retries=0`.
- Existing e2e on the changed routes (a11y/lab-reports, v2-01-screens, consult-screens, consult/upload, design/route-states-axe, journeys 03 and 09,
  pwa/05, 06-tabs, 08, reference-routes, schedule, security/unauth-pages, tests/e2e/shell, subscriptions/locked, tests/e2e/registers; 3 projects,
  `--retries=0`): `13 failed, 179 skipped, 515 passed (36.2m)` - all old selectors (listed above); fixed; rerun of the failing files `3 failed, 98 passed`
  (a strict text match on the document title, which the buttons' sr-only names repeat), fixed, `lab-reports-screens` desktop `17 passed`.
- `npm run typecheck` clean; `npx eslint .` `0 errors, 359 warnings` (375 before); `npm run inventory` `0 flagged`; `npm run ci:ui-policy` PASS
  (raw-palette 1429 vs baseline 3334; window-dialog 6; px-font 87).

### Lane rows (`npm run perf:latency -- --grep "R\.patient|D\.patient"`, 300 ms; evidence `evidence/11-02/lane-rows-300ms.{json,md}`; `20 passed (8.5m)`)
| Row | Calls median/max | Depth median/max | ms median/max |
|---|---|---|---|
| in-app.R.patient (`@budget`, was ceiling 10/2) | 1 / 1 | 1 / 1 | 398 / 418 |
| in-app.R.patient-visits (new) | 1 / 1 | 1 / 1 | 419 / 483 |
| in-app.D.patient (was 11/3) | 1 / 1 | 1 / 1 | 393 / 445 |
| full.R.patient (was 14/3) | 4 / 4 | 3 / 3 | 567 / 714 |
| full.R.patient-visits (new) | 5 / 5 | 3 / 3 | 822 / 896 |
| full.D.patient (was 15/4) | 4 / 4 | 3 / 3 | 569 / 641 |
Ceilings merged for these six rows only (lowered or new); no row raised. `save.D.allergies` not touched (the consult's editor is unchanged).

### Forward-fix items (11-02)
- FF-5 (low): the history's v1 "WhatsApp Rx" / "WhatsApp receipt" buttons are not rebuilt (Rx and receipt PDFs are; sharing stays on Today and the
  consult).
- FF-6 (low): dead code kept for its specs: `getPatientWithVersions`, `readPatientRecord`, `getPatientVisitHistory` (service) and
  `public.view_patient_record`; remove with their specs in 11-06.
- FF-7 (low): the header's "Refer" still opens the v1 `CreateReferralModal` (raw palette; loaded on demand). 11-06.

### Security-sensitive files
`supabase/migrations/000152_patient_profile.sql`, `supabase/tests/database/patient_profile.test.sql`, `features/patients/profile-{service,actions}.ts`,
`features/patients/service.ts` (updatePatient), `app/(dashboard)/patients/[id]/**` (the record's audit-once rule, 404 above the boundaries),
`tests/security/guard-manifest.ts`, `tests/security/guard/valid-inputs.ts`.

### Registries
`expected-migration.ts` 000151 -> 000152; schema snapshot `--write` 3118 lines, `--check` PASS; `npm run db:types` (+45 lines); pgTAP FLOOR 10402 +
REQUIRED_FILES; Vitest REQUIRED_FILES + `tests/patients/patient-profile-db.spec.ts`; `lib/db/errors.ts` + VOID_REASON_INVALID, DOCUMENT_VOIDED;
`lib/audit/audit.ts` COMMAND_ONLY + `patient_document.void`; guard manifest +3 -1; command catalog asserted in the new Vitest spec; no grant change on
existing objects (`grants.test.sql` untouched, green in the full run). New e2e under `tests/e2e/patients/` (desktop-chrome, pixel-7; iphone-15 for the
`@golden` case).

## 11-03 Staff lifecycle and settings

Scope: AUTH-05 UI, AUTH-06 UI, D-6, D-7, D-15; J-A2, J-A6, journey 2; CTO 10-P4 (Collections nav). Decisions E-33..E-42.

### Changes
- `supabase/migrations/000153_staff_lifecycle.sql`: commands `public.suspend_member`, `public.reactivate_member` (staff:invite; owner/admin targets need an owner;
  SELF_SUSPENSION; MEMBER_NOT_ACTIVE / MEMBER_NOT_SUSPENDED; LAST_OWNER; D-6 sessions deleted only when the member holds no other active membership),
  `public.transfer_ownership(p_tenant_id, p_membership_id, p_step_down, p_client_request_id)` (D-7, E-34); all DEFINER, lock_timeout 2s, guard block,
  `command_claim` first, row lock, direct audit `staff.suspended|reactivated|owner_transferred` (E-35), `command_complete`; membership writes move
  `settings` (and `schedule`) through the existing statement trigger, one statement each. Read `public.team_page(p_tenant_id)` (INVOKER, staff:invite) +
  `private.team_member_auth` (DEFINER, email and last sign-in of the clinic's non-removed members only; E-36).
- Service/actions: `features/staff/{schema,service,actions}.ts` (`readTeamPage`, `suspendStaff`, `reactivateStaff`, `transferOwnership`; actions
  `suspendStaffAction`, `reactivateStaffAction`, `transferOwnershipAction`, `reloadTeamPageAction`); `lib/auth/sensitive-actions.ts` +3
  (`staff.suspend`, `staff.reactivate`, `staff.owner_transfer`); `lib/auth/recent-auth-site.ts` (E-37: the 11-04 call site, used by
  `transferOwnershipAction` and `updateStaffMember` owner/admin grants); `lib/db/errors.ts` + SELF_SUSPENSION, MEMBER_NOT_SUSPENDED, TRANSFER_TARGET_INVALID.
- Settings regroup (D-15, E-39): `app/(dashboard)/settings/layout.tsx` (tab row by role, no call), `settings/team/{layout,page,loading}.tsx` (new),
  `settings/schedules/{layout,page,loading}.tsx` (new, E-41), `settings/billing` -> `settings/plan`, `settings/developer` -> `settings/integrations`
  (moved, unchanged), `/staff` deleted; `next.config.ts` 308s; `lib/observability/{client,server}-routes.ts` regenerated; RUM word kept (E-39).
- UI (V2-06 parts, 0 raw-palette): `components/settings/team/{team-view,invite-sheet}.tsx` (members with role, status, email, last sign-in; Change role,
  Make owner (owner, active admins), Suspend / Reactivate, Remove with reason; invitations with expiry, Resend, Revoke), `components/settings/settings-tabs.tsx`.
  Deleted: `components/staff/{staff-list,edit-staff-modal,invite-staff-form}.tsx`, `app/(dashboard)/staff/*` (E-40). `/join` restyled on tokens with the
  post-success install hint (no raw palette left in `app/(auth)/join/*`). aria-labels on `doctor-availability-card.tsx` and `clinic-profile-form.tsx` (E-41).
- Nav (E-38, CTO 10-P4): `lib/nav/nav-for-role.ts` Collections (owner, admin, receptionist = billing:view holders) and the IA settings entries;
  `components/shell/nav-icon.tsx` two icons. PO-ACTIONS 10-P4 marked done.
- Macros settings page (09B hand-off) not built (FF-8).

### Affected-test discovery
`grep -rln '"/staff\|/settings/billing\|/settings/developer\|(dashboard)/staff\|staff-list\|edit-staff-modal\|invite-staff-form\|Staff & Team\|Clinic Profile'
tests scripts`: `tests/auth/page-revoked-session.spec.ts`, `tests/subscriptions/locked-redirects.spec.ts`, `tests/nav/nav-for-role.spec.ts`,
`tests/observability/rum-collector.spec.ts`, e2e `a11y/v2-01-screens` (v1 staff form/modal cases replaced by a team page case), `a11y/settings-billing-screens`,
`perf/latency-{pages,budgets}.ts` + ceilings, `pwa/07-titles`, `security/unauth-pages`, `settings/developer-test-ping`, `shell/{changed-elsewhere,loading-states,
palette}`, `subscriptions/locked`; registries `tests/security/guard-manifest.ts` (+4 actions, 3 LEG3 exemptions with reasons), `tests/security/guard/valid-inputs.ts`
(+3), `tests/auth/sensitive-actions-db.spec.ts` (+3 cases), `supabase/tests/database/definer_functions.test.sql` (4 functions classified).

### Tests
- pgTAP `supabase/tests/database/staff_lifecycle.test.sql` (new, 63): catalogue; suspend matrix (receptionist, nurse, doctor FORBIDDEN; admin on owner /
  admin OWNER_REQUIRED; self; forged tenant; another clinic; no request id; removed member); effects (status, both sessions deleted, other sessions kept, audit,
  replay one row, again MEMBER_NOT_ACTIVE, versions); suspended member: no full clinic, has_permission false, 0 patients; dual member keeps sessions and clinic B;
  reactivate matrix and restore; transfer (admin refused, doctor / suspended admin / self TRANSFER_TARGET_INVALID, NULL step-down, transfer, replay, audit,
  step down in clinic C leaves one owner, the stepped-down owner refused); team_page (receptionist, forged tenant, another clinic NULL; order and statuses,
  removed not listed; emails and last sign-in; no removed / other-clinic email; invitations with expiry; me). First run `Files=1, Tests=63 ... Result: PASS`.
  Affected files: `grants, remove_member, clinic_versions, invitations_v2, staff_lifecycle, definer_functions, fk_indexes`: `Files=7, Tests=452 ... PASS`.
  Full `npx supabase test db` (after the e2e runs, DB not reset): `Files=92, Tests=10365`, failures `clinical_review_fixes`, `prescription_seal`,
  `rx_pdf_write_once` (`duplicate key value violates unique constraint "prescriptions_pkey"`: their fixtures select `public.visits` by id suffix over the
  whole database, so e2e-seeded visits collide; pre-existing, FF-10) and the known `restore_drill_checks.sql`; database files = 10365 - 1 + 40 + 33 + 28 =
  10465 = new FLOOR.
- Fails-without (High, T-11-03: suspended member keeps access): every authz helper's `status = 'active'` rewritten to `status IS NOT NULL` inside the test's
  transaction (DO block over `pg_get_functiondef`, rolled back): `Failed 4/63`, e.g. `Failed test 27: "the suspended doctor has no full clinic" have: 1 want: 0`,
  `Failed test 29: "the suspended doctor reads no patient (JWT still valid)" have: 1 want: 0` (also 28, 32). Restored; green. (Replacing only
  `authz.full_tenant_ids` did not go red: `authz.active_tenant_id` gates on status too - defence in depth.)
- Vitest `tests/staff/staff-lifecycle-db.spec.ts` (new, 4): catalog of the 3 commands; admin suspends a receptionist (their RLS reads 0), replay one audit row,
  again MEMBER_NOT_ACTIVE, team page shows suspended with the email, no clinic-B member, reactivate restores; another clinic NOT_FOUND; receptionist no team page;
  transfer matrix and step down. `npx vitest run tests/staff`: `Tests 11 passed (11)`. `npx vitest run tests/security tests/auth/sensitive-actions-db.spec.ts
  tests/permissions tests/integration/auth/remove-member.spec.ts`: `Test Files 35 passed (35)`, `Tests 1671 passed (1671)`. `tests/nav tests/observability`:
  `Tests 2 failed | 457 passed` - the 2 are `tests/nav/record-layouts-db.spec.ts` (500 / network lookup cases), which fail identically with this plan's changes
  stashed (pre-existing in this environment).
- e2e (new): `tests/e2e/settings/team.spec.ts` (suspend/reactivate two contexts with `auth.sessions` checked, invitations expiry/resend/revoke, transfer with
  step down, 308s, axe 0 serious/critical on the five settings pages at 360/820/1280), `tests/e2e/auth/{j-a2-invite,j-a6-remove}.spec.ts`,
  `tests/e2e/journeys/journey-02-clinic-onboarding.spec.ts` (`@golden`); support `tests/e2e/support/{team-journey,own-member}.ts`. First desktop run
  `4 failed, 12 passed` (the new invitation row: state not refreshed by `router.refresh()` -> `reloadTeamPageAction`, E-40; axe `label` / `select-name` on the
  v1 availability card and the clinic form -> aria-labels; the axe test's 30 s timeout -> 120 s); then 3 projects `--retries=0`: `23 passed (2.8m)`, `2 skipped`.
- Existing e2e on the changed routes (12 files, 3 projects, `--retries=0`): `196 passed (10.1m)`, `74 skipped`, 0 failed.
- `npm run typecheck` clean; `npx eslint .` `0 errors, 349 warnings` (359 before); `npm run inventory` exit 0, `0 flagged`; `npm run ci:ui-policy` PASS
  (raw-palette 1327, px-font 82, window-dialog 6).

### Lane rows (`npm run perf:latency -- --grep "O\.team|O\.settings-clinic|O\.suspend"`, 300 ms; evidence `evidence/11-03/lane-rows-300ms.{json,md}`; `13 passed (4.0m)`)
| Row | Calls median/max | Depth median/max | ms median/max |
|---|---|---|---|
| in-app.O.team (`@budget`, renamed from in-app.O.staff, ceiling was 2/1) | 1 / 1 | 1 / 1 | 418 / 638 |
| full.O.team (renamed from full.O.staff, was 5/3) | 4 / 4 | 3 / 3 | 917 / 1141 |
| in-app.O.settings-clinic (unchanged) | 3 / 3 | 2 / 2 | 438 / 471 |
| full.O.settings-clinic (unchanged) | 6 / 6 | 4 / 4 | 686 (first sample data mark) |
| save.O.suspend (new) | 5 / 5 | 4 / 4 | 1068 / 1168 (over the 500 ms report-only target) |
The first save.O.suspend run measured 17 calls / depth 7: `forgetSessionContext()` in the action refreshed the whole page in the action's answer; removed for
suspend/reactivate (the caller's membership is unchanged) -> 5/4: the three sensitive-action checks (session_is_live, memberships, my_tenant_access), the
command and one session_bootstrap, the same shape as `save.O.refund` (ceiling 5/4). An earlier run also failed calibration (`PATCH /rest/v1/memberships recorded
0, Kong 1`): the test's own member retirement ran inside the measured window; moved to the next sample's prepare. Ceilings merged for my rows only
(in-app.O.team 1/1, full.O.team 4/3, save.O.suspend 5/4; the two renamed `.staff` entries dropped); no row raised.

### Forward-fix items (11-03)
- FF-8 (low): the macros settings page (09B hand-off) is not built; macros stay managed from the consult. 11-05/11-06 or v2.1.
- FF-9 (low): `owner_is_practicing_doctor` applies to every owner, so an admin made owner by a transfer is listed among the doctors while the flag holds
  (pre-existing multi-owner semantics). Decide at V2-13 (clinic settings) whether the flag should name one owner.
- FF-10 (low, test fixtures): `clinical_review_fixes`, `prescription_seal`, `rx_pdf_write_once` pgTAP select `public.visits` by id suffix across the whole
  database; they fail on a database that e2e or Vitest seeded (`npx supabase db reset --local` first, as CI does). Scope the selects to the file's tenant.
- `save.O.suspend` ms over target (report-only): the sensitive-action checks are sequential (D-11 / 09D-01a); V2-14 perf pass.

### Security-sensitive files
`supabase/migrations/000153_staff_lifecycle.sql`, `supabase/tests/database/staff_lifecycle.test.sql`, `supabase/tests/database/definer_functions.test.sql`,
`features/staff/{actions,service,schema}.ts`, `features/settings/actions.ts` (`updateStaffMember` recent-auth site), `lib/auth/{sensitive-actions,recent-auth-site}.ts`,
`app/(dashboard)/settings/{layout,team/**,schedules/**}`, `app/(auth)/join/**`, `next.config.ts` (redirects), `lib/nav/nav-for-role.ts`,
`tests/security/guard-manifest.ts`, `tests/security/guard/valid-inputs.ts`.

### Registries
`expected-migration.ts` 000152 -> 000153; schema snapshot `--write` 3128 lines, `--check` PASS; `npm run db:types` (+26 lines); pgTAP FLOOR 10402 -> 10465 +
REQUIRED_FILES; Vitest REQUIRED_FILES + `tests/staff/staff-lifecycle-db.spec.ts`; `lib/db/errors.ts` +3 reasons; guard manifest +4; sensitive actions +3; command
catalog asserted in the new Vitest spec; no grant change on existing objects (`grants.test.sql` green). New e2e files under `tests/e2e/settings/`,
`tests/e2e/auth/`, `tests/e2e/journeys/` (desktop-chrome, pixel-7; iphone-15 for `@golden`).

## 11-CI fix pass 1

Input: CI run 46249983591 (draft PR #27 at 959a284d) failures, plus everything red after 11-03 (5187d97c). Start: `npx supabase db reset --local`. Decisions E-43..E-46.

### Failures, root cause, fix
| Item | Root cause | Fix |
|---|---|---|
| static `ci:ai-l1` L1-R5 `overview-tab.tsx:51,111,117,121` | 11-02 wrote "AI" copy in a file that is not an AI-02 labelled file | E-46: copy from `ai-objection-field.tsx` constants. `npm run ci:ai-l1`: `ai-l1: PASS` |
| `tests/nav/record-layouts-db.spec.ts` (500, network) | 11-02 regression in the TEST's injection: the patient layout now reads through one `rpc/patient_profile` call, but the blip still failed only `/rest/v1/patients`, so the patient lookup never failed (blipped 1 < 2; `rendered`). Layout behaviour is correct (a failed profile read is `RecordLookupError`) | blip paths `/rest/v1/visits` + `/rest/v1/rpc/patient_profile`; assertions unchanged |
| `tests/auth/active-clinic-removed-db.spec.ts` (wrapped page) | 11-01's rebuilt patients page caught every `requireServiceContext` error and redirected to /today (`NEXT_REDIRECT`), hiding `ActiveClinicMembershipEndedError` from `withPageAuth`; same pattern in visits, referrals, collections (10-05), reports | E-44 `redirectRefusedPage` on all five |
| `tests/setup/teardown.spec.ts` FK coverage | 000152 added `patient_documents.voided_by` (NO ACTION to auth.users) | listed in `NO_ACTION_USER_REFS` |
| `tests/observability/{client,server}-routes.spec.ts` | stale at 959a284d; 11-03 regenerated them | `--write` again: no diff (fresh) |
| NEW after 11-03: `tests/design/design-review-09e.spec.ts` BottomBar caption <= 9 | 11-03 put "Collections" (11 chars) on the receptionist's BottomBar | E-43; `tests/nav/nav-for-role.spec.ts` expectations updated (bar of 3 for the receptionist; the "fills up to four" rule excludes Collections) |
| e2e `pwa/06-update.spec.ts:171` @golden skew (3 projects) | 11-02's `EditPatientSheet` wrapped `updatePatient` in `try/catch` and showed "could not be saved", so the unknown-Server-Action rejection never reached the skew guard (`unhandledrejection`); screenshot showed the inline error and no update toast | E-45 `noteAppError` in the catch (also `documents-tab` view/share) |
| local only: `tests/ops/{backup-roundtrip-db,restore-guards}.spec.ts` | `age` not installed on this VM (CI installs it in "Backup tools") | `ops/bin/install-age.sh` (pinned, sha256 verified): `Tests 57 passed (57)` |
| FF-10 pgTAP fixtures | prescriptions seeded from `public.visits` by id suffix across the whole DB | scoped to the file's tenant in `clinical_review_fixes`, `prescription_seal`, `rx_pdf_write_once` |

### Commands and counts (tool output)
- Static (as ci.yml): `npm run typecheck` clean; `npm run lint` `0 errors, 349 warnings`; `npm run inventory` `0 flagged, 9 noted`; `npm run ci:ai-l1` PASS;
  `npm run ci:ui-policy` PASS; `assert-no-doc-grep-tests` PASS (706 files); `env-example --check`, `check-auth-config` (41 settings), `workflow-policy` (7) PASS.
  `assert-no-env-files` fails locally only on git-ignored `.claude/worktrees/*/.env.*` (agent worktrees; not in a CI checkout).
- Vitest full (`npx vitest run`, fresh reset, before the fixes landed in the loaded modules): `Test Files 6 failed | 444 passed (450)`, `Tests 5 failed | 8922 passed (8927)`
  (the 5 + 2 suites above). `assert-vitest-report.mjs`: floor 6455, 340 required files present apart from the two `age` suites. After the fixes, the affected set
  (`tests/auth/{page-revoked-session,auth-outage-db,active-clinic-removed-db}`, `tests/subscriptions/locked-redirects`, `tests/nav`, `tests/design`, `tests/setup/teardown`, `tests/ci`):
  `Test Files 54 passed (54)`, `Tests 1140 passed (1140)`; `tests/ops` two suites `57 passed`.
- pgTAP after a fresh reset (`npm run test:pgtap`, then `assert-pgtap-report.mjs`): `files=91 tests=10465 passed=10465 failed=0 skipped/todo=0 floor=10465 required=91`, `PASS`.
- e2e (`npm run e2e:build`): `pwa/06-update.spec.ts` desktop-chrome + pixel-7 + iphone-15 `--retries=0`: first `1 failed, 8 passed` (desktop, skew), after E-45 `25 passed (1.9m)`.
  Changed-route / nav specs (`shell/{nav-per-role,design-review-09e,ui-checks}`, `pwa/08-layout`, `billing/collections`, `registers/*`, `patients/profile`, `settings/*`,
  `auth/{j-a2-invite,j-a6-remove}`), three projects `--retries=0`: `132 passed (11.0m)`, `99 skipped`, 0 failed.

### Security-sensitive files
`lib/auth/page.ts` (`redirectRefusedPage`), the five register pages, `lib/nav/nav-for-role.ts`.


## 11-04 Owner TOTP, recent auth, session policy, auth events

Scope: AUTH-08 clinic side, AUTH-09, FT-06, FT-07; D-8 to D-12, D-16; J-A7, J-A11. All six steps built (no split). Decisions E-47..E-57.

### Changes
- `supabase/migrations/000154_session_policy_auth_events.sql` (E-9): `private.session_age_token_hook` replaced from its 000030 body (amr rule kept)
  + the 14-day time-box and 7-day inactivity refusals from `auth.sessions` (GoTrue v2.197.0 calls the hook BEFORE it moves `refreshed_at`: probed on
  the local stack, the hook sees the previous refresh) + `sess_iat` claim; constants `private.session_policy_{max_age,idle}_seconds()`;
  `ops.auth_events` + `ops.auth_events_overflow` (RLS on, no policy, no API grant), `ops.auth_events_cap()` 200,000, `ops.auth_events_user_daily_cap()` 50;
  `public.log_auth_event` (DEFINER, closed lists, actor auth.uid(), E-54); `public.my_account_security()` / `public.my_totp_enrolled()` (E-47);
  `ops.cleanup()` (000122 body) + auth events and overflow 180 days.
- Gate: `lib/auth/recent-auth-rules.ts` (pure rule, refusal reader), `lib/auth/recent-auth.ts` (`requireRecentAuth`, `callerHasTotp`),
  `lib/auth/sensitive-actions.ts` (`RECENT_AUTH_ACTIONS`, + `account.email_change`, `account.mfa_unenrol`); `lib/auth/recent-auth-site.ts` deleted (E-51).
  Guard added to `updateStaffMember` (owner/admin grant), `transferOwnershipAction`, `createApiKey`, `revokeApiKey`, `createWebhookSubscription`,
  `deleteWebhookSubscription`, `GET /api/patients/[id]/export` (403 `{ error, reason }`), `unenrolTotpAction`, `requestEmailChangeAction`.
- Account: `features/auth/security.ts` + `security-actions.ts` (8 actions: record sign-in, dismiss prompt, re-auth, TOTP start/verify/unenrol, email
  change request/confirm), events at sign-in, re-auth, enrol, unenrol, email change; `features/auth/service.ts` events at password change / reset
  completion; `app/auth/signout/route.ts` `auth.sign_out_all` before a global sign-out. Notices (D-16): `lib/email/templates/account-notice.ts`
  (tag `account-notice`) for factor added/removed and email changed.
- Session policy app side: `lib/auth/session-policy.ts`; `proxy.ts` ends a session past 14 days from `sess_iat` (E-55); `lib/auth/auth-failure.ts`
  treats the hook's 403 refusal (`code: unknown`, the hook's fixed message `TOKEN_HOOK_REFUSAL_MESSAGE`) as definitive (found by the session-policy
  e2e: without it the proxy kept the refused session as "Auth unavailable" and never reached /login; also true of the 03-13e refusal before).
- Idle (D-9): `lib/auth/idle.ts`, `components/shell/idle-guard.tsx` (in the app shell), `hardSignOut("idle", deps, { email })` -> `/login?email=`;
  the login page prefills it (E-56).
- UI: `app/(dashboard)/profile/security/{page,loading}.tsx`, `components/profile/security/security-view.tsx` (TOTP enrol with QR and key, turn off
  behind recent auth, owner email change with both codes, staff re-invite copy, last sign-in, Sign out of all devices); link on `/profile`;
  `components/auth/reauth-dialog.tsx` (`useRecentAuth`) wired into the Team page (role grant, transfer), Integrations (keys, webhooks) and the DPDP
  export (E-57); login: the TOTP code step after the password when a verified factor exists, `recordSignInAction`, owner prompt flag;
  `components/shell/totp-prompt.tsx` (E-52).
- Tests helpers: `tests/helpers/totp.ts` (D-12, RFC 6238 vector 94287082 checked), `tests/helpers/session-time-travel.ts` (psql into the local
  container only).

### Deviations
- E-47 (`my_account_security` for `my_last_sign_in`), E-48 (TOTP freshness), E-50 (email-change audit in ops.auth_events), E-52 (non-blocking prompt;
  no separate post-onboarding prompt), the auth-failure classification change above (needed for D-8 to sign out at all).

### Affected-test discovery
`grep -rln "recentAuthCheckpoint\|recent-auth-site\|session_age_token_hook\|ops.cleanup\|hardSignOut\|dpdp-export-actions\|DeveloperSettingsView\|auth/signout\|changePassword" tests scripts`:
`tests/auth/sensitive-actions-db.spec.ts` (2 new cases; the password control now also sees `rpc:log_auth_event` and checks the event row),
`tests/security/guard-manifest.ts` (+8 actions, +4 LEG3 exemptions), `supabase/tests/database/definer_functions.test.sql` (3 functions classified),
`tests/authz/table-matrix.ts` (+ `ops.auth_events` row; `npm run authz:gen`), `tests/authz/table-matrix.spec.ts` (DELETE column `rpc_only`), `tests/ops/ops-cleanup-db.spec.ts` (two new count keys), `tests/auth/session-age-token-hook-db.spec.ts`,
`tests/integration/auth/session-age-token-hook.spec.ts`, `tests/ops/ops-cleanup-db.spec.ts`, `tests/pwa/hard-sign-out.spec.ts` (unchanged, green),
e2e `auth/*`, `settings/*`, `patients/profile`, `a11y/v2-01-screens`.

### Tests
- pgTAP `session_policy.test.sql` (new, 24), `auth_events.test.sql` (new, 34): first run of session_policy `Bad plan. You planned 24 tests but ran 20`
  (`permission denied to set role "supabase_auth_admin"`: replaced by privilege checks), then `Files=2, Tests=58 ... PASS`. definer_functions first
  `Failed tests: 1-2` (unclassified), fixed. Full (`npx supabase db reset --local`, `npm run test:pgtap`, `assert-pgtap-report.mjs`): first
  `Files=93, Tests=10523` with `authz_completeness` 2 failing (`Extra records: (ops.auth_events)`), matrix row added, then
  `pgtap-report-gate: files=93 tests=10619 passed=10619 failed=0 ... floor=10619 required=93`, `PASS`.
- Fails-without (High T-11-04: an expired session keeps working): the 000030 hook body re-created at the top of a copy of session_policy.test.sql
  (rolled back): `Failed 6/24`, e.g. `Failed test 7: "a session created 14 days + 1 s ago is refused (403)"`, `Failed test 24: "the same session moved
  15 days back is refused"` (also 8, 11, 13, 18). Restored; green.
- Fails-without (High T-11-05: sensitive action without re-auth): the `requireRecentAuth` call in `transferOwnershipAction` replaced by `{ ok: true }`
  (local edit, restored): `tests/auth/recent-auth-db.spec.ts` `Tests 1 failed | 24 passed (25)`, `× password 11 minutes old:
  'features/staff/actions.ts#transferOwn…' ('most-sensitive') is refused with RECENT_AUTH_REQUIRED` (`returned ... MEMBER_NOT_FOUND`: the body ran).
- Vitest new: `tests/auth/recent-auth.spec.ts` (matrix: aal1 with factor refused, aal2 fresh allowed / 11 min refused, no factor password 9 min
  allowed / 11 min refused, 600 s boundary, emailed code never counts, most-sensitive dead session refused; refusal reader; D-11 list on the sensitive
  list; constants equal the SQL ones; proxy time-box; idle paths and target; UA class; hook refusal definitive) and `tests/auth/recent-auth-db.spec.ts`
  (every RECENT_AUTH entry refused with an 11-minute-old password and nothing of its body run, control passes; password re-auth replaces the session
  (old row gone) and the call passes; TOTP enrol through the actions, aal1 refused and asked for the code, TOTP re-auth passes, 11-minute-old code
  refused, unenrol behind the fresh code; sign-in event and prompt flag; GoTrue refuses the refresh of a 15-day / 8-idle-day session, sess_iat
  equals the session creation). First run `2 failed | 23 passed (25)` (the account actions' refusal shape not read by `recentAuthRefusal`: fixed in the
  reader), then `Tests 42 passed (42)` for both files.
- Affected Vitest (`tests/auth tests/security tests/setup tests/observability tests/nav tests/pwa/hard-sign-out.spec.ts`): first `Test Files 2 failed |
  94 passed (96)`, `Tests 14 failed | 3085 passed (3099)`: guard static kind (a `"billing"` literal read as a permission: typed constant, E-53), four
  leg-3 positive controls (exempted with reasons), P1-34 (a `@supabase/supabase-js` value import in security.ts: replaced by `createPublicClient`).
  Rerun of the failing files + the two auth specs: `Test Files 4 passed (4)`, `Tests 1041 passed (1041)`. Then `tests/authz tests/ops/ops-cleanup-db
  tests/api/readiness-probe-db tests/ci tests/auth/{recent-auth,recent-auth-db,sensitive-actions-db,password-service} tests/integration/auth
  tests/pwa/hard-sign-out tests/setup`: `Test Files 2 failed | 60 passed (62)` (matrix DELETE column and the cleanup's count keys: new ops table), fixed,
  `Tests 42 passed (42)` for the two files.
- e2e new (`tests/e2e/auth/{j-a7-idle,j-a11-owner-totp,session-policy,email-change,security-page}.spec.ts`), desktop first run `6 failed, 12 passed`
  (session counts: the seed helper's own API session; J-A11 an ambiguous "Role" label and an empty name; session-policy never reached /login: the hook
  refusal classified as "unavailable", fixed in auth-failure.ts), then all green. Final, three projects `--retries=0`
  (`tests/e2e/auth tests/e2e/settings tests/e2e/patients/profile.spec.ts tests/e2e/a11y/v2-01-screens.spec.ts`): `113 passed (10.0m)`, `9 skipped`, 0 failed.
- `npm run typecheck` clean; `npx eslint .` `0 errors, 349 warnings` (349 before; autoFocus kept off the new fields); `npm run inventory`
  `0 flagged, 9 noted`; `npm run ci:ui-policy` PASS (raw-palette 1324, window-dialog 5); `npm run ci:ai-l1` PASS.

### Lane rows (`npm run perf:latency -- --grep "O\.profile-security|in-app\.O\.team|in-app\.R\.patient "`, 300 ms; evidence `evidence/11-04/lane-rows-300ms.{json,md}`; `12 passed (2.9m)`)
| Row | Calls median/max | Depth median/max | ms median/max |
|---|---|---|---|
| in-app.O.profile-security (new) | 1 / 1 | 1 / 1 | 371 / 401 |
| full.O.profile-security (new) | 4 / 4 | 3 / 3 | 587 / 851 |
| in-app.O.team (`@budget`, unchanged) | 1 / 1 | 1 / 1 | 369 / 388 |
| in-app.R.patient (`@budget`, unchanged; the idle guard adds no call) | 1 / 1 | 1 / 1 | 401 / 409 |
Ceilings added for the two new rows only; none raised. The proxy check reads claims only (no call): the unchanged `@budget` rows above.

### Forward-fix items (11-04)
- FF-11 (low): the password re-entry signs in from the app server, so GoTrue's per-IP sign-in limit counts the server's IP for re-auth (E-49);
  hosted `sign_in_sign_ups` limit to be watched (re-auth is rare); a client-IP forward or a browser-side re-entry is the alternative.
- FF-12 (low): no separate owner TOTP prompt right after clinic onboarding (the next sign-in shows it, E-52).
- FF-13 (low): API keys / webhooks dialogs are v1 modals; the re-auth dialog opens over them (not covered by an e2e; the gate itself is covered in
  Vitest). 11-06 rebuilds them.

### PO / staging
- At the 11-P1 staging migrate: 000154 replaces the hook body; the hook stays enabled (03-E3); nothing to switch. 11-P3 already covers TOTP and secure
  email change.

### Security-sensitive files
`supabase/migrations/000154_session_policy_auth_events.sql`, `supabase/tests/database/{session_policy,auth_events,definer_functions,authz_*}.test.sql`,
`proxy.ts`, `lib/auth/{recent-auth,recent-auth-rules,sensitive-actions,session-policy,auth-failure,hard-sign-out,idle,ua-class}.ts`,
`features/auth/{security,security-actions,service}.ts`, `app/auth/signout/route.ts`, `app/api/patients/[id]/export/route.ts`,
`features/{staff,settings,api-keys,webhooks}/actions.ts`, `app/(auth)/login/page.tsx`, `components/auth/reauth-dialog.tsx`,
`tests/security/guard-manifest.ts`, `tests/helpers/{totp,session-time-travel}.ts`.

### Registries
`expected-migration.ts` 000153 -> 000154; schema snapshot `--write` 3164 lines, `--check` PASS; `npm run db:types`; pgTAP FLOOR 10465 -> 10619 +
REQUIRED_FILES (2); Vitest REQUIRED_FILES + `tests/auth/recent-auth{,-db}.spec.ts`; guard manifest +8; `lib/observability/{client,server}-routes.ts`
regenerated (+ /profile/security); authz matrix + AUTHZ-MATRIX.md regenerated; no new P0001 reason in `lib/db/errors.ts` (the function's
UNAUTHENTICATED/FORBIDDEN/INPUT_INVALID exist); no command (no catalog entry); no grant change on existing objects.

## 11-05 Public pages, PWA entries, journey 10

Scope: M4.7 public token pages, the Profile PWA entries (PWA_STRATEGY :473, 06 hand-off), journey 10 (D-14). No migration. Decisions E-58..E-62.

### Changes
- Public parts (E-59): `components/public/public-page.tsx` (new, server-safe: `PublicPage`, `PublicCard`, `PublicStateCard` with `data-public-state`,
  `ClinicHeader`, `CallClinicLink` (`tel:`), `DetailList`, `linkButtonClassName` from `lib/ui/variants`). 0 raw palette, 0 px-font in every touched file.
- `app/r/[token]/page.tsx`, `app/reports/view/page.tsx` rebuilt on them (`force-dynamic`); token checks unchanged (`resolveShareToken`,
  `resolveSharedObject` / `signSharedObject`).
- `app/reschedule/[token]/page.tsx` -> server page (malformed token refused with no call) + `components/public/reschedule-view.tsx` (client; the route
  `/api/reschedule/[token]` unchanged; the state named by the HTTP status: 404 not found, 410 used/expired, 400 closed, 409 not online or
  clinic unavailable, else error with Try again).
- PWA (E-61): `components/shell/use-update-check.ts` (one check: `checkForUpdatesNow` = `checkForWorkerUpdate` + the session-status check; toasts
  unchanged); `components/shell/more-sheet.tsx` uses it; `components/shell/user-menu.tsx` + "Check for updates"; `components/profile/app-entries.tsx`
  (Install app / Open in Chrome / Open in Safari when an install path exists, Check for updates, version) on `app/(dashboard)/profile/page.tsx`
  (its header moved to tokens: touched-file rule).
- Journey 10 (E-58): `tests/e2e/support/app-env.ts` `MSG91_WEBHOOK_SECRET` = `LOCAL_MSG91_WEBHOOK_SECRET` (placeholder, `tests/setup/test-env.ts`;
  `findAppServerEnvProblems` refuses any other value; `tests/setup/e2e-app-env.spec.ts` +1 case). `MESSAGING_PROVIDER` stays `sink`.
- Static fix (E-62): `components/profile/security/security-view.tsx` (no `font-mono`), `endSessionByToken` moved from `features/auth/security.ts`
  to `features/auth/service.ts`.
- Lane: `tests/e2e/perf/latency-budgets.ts` + `full.P.share-link`; `tests/e2e/perf/page-latency.spec.ts` "public page rows" (signed out,
  `sessionContext: false`); `tests/e2e/perf/latency-ceilings.json` + that row only.

### Fields shown per public page and state (before -> after; the reviewer's checklist, T-11-09)
| Page / state | Before 11-05 | After 11-05 |
|---|---|---|
| `/r` ok | clinic name, address, phone (Call); kind badge; report date; title; patient name; preview (signed URL); Download; footer | same fields (badge in title case) |
| `/r` restricted (expired clinic's Rx) | clinic name; valid or not; doctor; registration no.; issued on; notice | same |
| `/r` revoked / expired | clinic phone (Call clinic) | same (title "Link revoked" / "Link expired") |
| `/r` unknown token | "Link Expired", no clinic data | "Link not found", no clinic data (E-60) |
| `/r` invalid shape, clinic unavailable | fixed texts | same |
| `/reports/view` ok | clinic name, address; "Verified record"; title; abnormal flag; file name; patient; report date; type; size; clinic note; preview; Download; expiry | same + clinic phone as Call clinic (E-60; clinic contact, not PHI) |
| `/reports/view` revoked / expired | clinic phone as plain text | clinic phone as Call clinic |
| `/reports/view` unknown / other kind / invalid / clinic unavailable | fixed texts, no clinic | same |
| `/reschedule` choose | clinic name, phone; doctor name, specialty; current time; free slots | same (address never shown, as before) |
| `/reschedule` done | doctor, new time, clinic name, phone | same |
| `/reschedule` refusals | the route's fixed text | same text; title by status; no Call clinic (route returns no clinic data) |
No patient field appears in any state where it was not shown before; `/join` unchanged (re-checked at 320).

### Deviations
- E-58: journey 10 reads the delivery status from the database (no staff screen shows it); E-61 the menu item at every width;
  E-62 static fixes of 11-04 files.
- Fails-without: 11-05 names no High control of its own (T-11-09 is covered by the unchanged token RPCs and 11-02's revocation proof); the new
  specs assert the refusals (wrong webhook secret 401 and no change; repeated DLR no second audit row; other clinic never shown).

### Affected-test discovery
`grep -rln "/r/\|/reschedule/\|reports/view\|check-updates\|Check for updates\|Account menu\|Download Official PDF" tests`: `subscriptions/share-verification`,
`security/unauth-pages`, `patients/profile` (revoked text kept), `schedule/schedule` (reschedule page in clinic time), `design/keyboard/clinical-a`,
`shell/user-menu-keyboard` (order updated), `shell/toasts`, `pwa/ui-checks`, `pwa/ui-checks-06-06`, `pwa/05-cache-audit`, `pwa/10-ipados` (own project,
regex unaffected), `auth/{j-a2-invite,security-page,j-a11-owner-totp,signout}`, `journeys/journey-04`, `jobs/run-route`.

### Tests (counts from tool output)
- Vitest (`tests/setup tests/config tests/messaging tests/jobs tests/pwa tests/labs tests/security tests/auth tests/ci
  tests/subscriptions/lock-enforcement.spec.ts tests/api/readiness-probe-db.spec.ts tests/observability`): first attempt refused at config load
  (`MSG91_WEBHOOK_SECRET must be unset, "x" or end in "-not-real"`: the Vitest lane's own value; the rule moved to the app-server guard), then
  `Test Files 184 passed (184)`, `Tests 4566 passed (4566)`.
- e2e new (`tests/e2e/public/{share-link,report-view,reschedule,join-320}.spec.ts` + `support.ts`, `tests/e2e/journeys/journey-10-patient-messaging.spec.ts`,
  `tests/e2e/pwa/profile-entries.spec.ts`): first desktop run `2 failed, 14 passed` (a multi-row seed insert sent NULL `expires_at`; one insert per
  link), then desktop `14 passed`; three projects `--retries=0`: `31 passed (2.6m)`, `2 skipped` (desktop-only cases on pixel-7). Every public state
  at 320/360/820/1280 with axe 0 serious/critical and no horizontal scroll (desktop; phones at their width); `no-store` and no `Set-Cookie` asserted.
- Existing e2e on the changed routes (16 files listed above, three projects, `--retries=0`): `192 passed (13.2m)`, `44 skipped`, 0 failed.
- `npm run typecheck` clean; `npm run lint` `0 errors, 349 warnings`; `npm run inventory` `0 flagged, 9 noted`; `npm run ci:ai-l1` PASS;
  `npm run ci:ui-policy` PASS (was FAIL at HEAD, E-62; raw-palette 1253, px-font 74, window-dialog 6; 0 findings in touched files);
  doc-grep PASS; env-example matches; client/server route registries match (no route added or removed).

### Lane rows (`npm run perf:latency -- --grep "full.P.share-link|in-app.R.patients "`, 300 ms; evidence `evidence/11-05/lane-rows-300ms.{json,md}`; `10 passed (1.5m)`)
| Row | Calls (5 samples) | Depth | ms median/max |
|---|---|---|---|
| full.P.share-link (new) | 5,5,5,5,5 | 5,5,5,5,5 | 1410 / 1450 |
| in-app.R.patients (`@budget`, unchanged) | 1 | 1 | 381.5 / 407.4 |
Ceiling added for `full.P.share-link` only (5/5, the baseline); re-run `9 passed (50.6s)`. No row raised.

### Forward-fix items (11-05)
- FF-14 (low): no staff screen shows a message's delivery status (journey 10 reads the row); the `/r` ok path is 5 sequential calls
  (token resolve, share_token_object, access check, sign); both for V2-12 (messaging governance) / V2-14 (perf).

### Security-sensitive files
`app/r/**`, `app/reports/view/**`, `app/reschedule/**`, `components/public/*`, `features/auth/{security,service}.ts` (helper moved, same body),
`tests/setup/test-env.ts` and `tests/e2e/support/app-env.ts` (webhook placeholder and its guard).

## 11-merge feature/v2 and CI fix pass 2

Input: branch at b862b3a9 (11-00..11-05), `git merge --no-ff origin/feature/v2` (64878e98: V2-12A PR #26, V2-12B PR #28, migrations 000160-000169), and the CI run
46279704268 fix list. Decisions E-63..E-69 (migration map at the top of the decisions table).

### Conflicts and how they were resolved (merge commit 02af0db6)
| File | Resolution |
|---|---|
| `.gitleaksignore`, `.planning/PO-ACTIONS.md` | union (one comment for the shared 243a865f fingerprint; 12A/12B PO sections kept after 11's line) |
| `app/api/ready/expected-migration.ts` | the newest migration: 000170 in the merge, 000174 after E-69 |
| `lib/observability/{client,server}-routes.ts` | regenerated (`--write`): 12B `/settings/ai` + 11's routes; `/settings/billing`, `/settings/developer`, `/staff` gone (11-03) |
| `tests/e2e/support/app-env.ts` | 11's `MSG91_WEBHOOK_SECRET` + 12B's Vertex stub env (AI on against the loopback stub) |
| `components/clinical/ai-objection-field.tsx` | 12B's final notice (asserted equal to `terms.ts`) + 11's card constants |
| `components/patients/patient-detail-view.tsx` | stays deleted; 12A's reminder opt-in card ported to the Consent tab (E-65) |
| `components/settings/developer/developer-settings-view.tsx`, `features/api-keys/actions.ts` | 12A's scopes argument inside 11's `guarded(...)` / after `requireRecentAuth` |
| `features/patients/{actions,consent}.ts` | 12A/12B actions kept without `revalidatePath` (E-66); 11's removal of `getPatientVisitHistory` kept |
| `features/staff/actions.ts`, `lib/auth/sensitive-actions.ts`, `tests/security/guard-manifest.ts`, `tests/auth/sensitive-actions-db.spec.ts`, `tests/ops/ops-cleanup-db.spec.ts`, `definer_functions.test.sql` | union of entries (`generateSoapAction` dropped: 12B deleted `features/ai/actions.ts`) |
| `authz_matrix.test.sql` | regenerated (`npm run authz:gen`): 7104 cells, 74 targets |
| `scripts/ci/assert-pgtap-report.mjs` | union of REQUIRED_FILES; FLOOR 11272 = 10911 + V2-11's 361 (arithmetic in the comment), measured equal |
| `scripts/drift/schema-snapshot.txt`, `types/database.ts` | regenerated from the local DB after `db reset` |
| non-conflicting fallout | `npm ci` (zod 4, ai 7); `features/staff/schema.ts` `z.record(z.string(), ...)`; `profile-service` `actorType` test removed (E-66); `recent-auth-db.spec.ts` `createApiKey(name, scopes)` |

### Migration overlap check (E-63, E-68, E-69)
Objects both a V2-11 migration and a 00016x migration create or replace (grep of CREATE [OR REPLACE] FUNCTION/VIEW, CREATE TRIGGER, CREATE POLICY, ALTER TABLE,
GRANT/REVOKE, plus the closed lists `private.log_command_audit` actions and `private.audit_metadata_keys`, the token hook, `ops.ensure_schedules`): only `ops.cleanup()`.
`private.log_command_audit` (V2-11 only), `public.today_board` (V2-11 only), `private.session_age_token_hook` (V2-11 only): untouched by 16x. Semantics checked:
000163 `memberships_revoke_api_keys` on status change works with 11-03 suspend; 000164 `member_share_link_ok` needs an unrevoked token, and a 11-02 void revokes them.
First fix: `000170_reconcile_11_after_12.sql`. Then the CI gate `migration-immutability --against origin/feature/v2` failed (E-68), and the CTO decision E-69 renumbered
V2-11 to 000170-000174 (a7417b1a), folding the reconcile into 000174 (`ops.cleanup` = 000164 body + auth-events block). Fails-without (before the renumber, 000164's
body applied inside a rolled-back transaction): `select ops.cleanup() ? 'auth_events'` -> `f`; with the fix -> `t` (auth_events.test.sql case 4 needs the key).
After E-69: `migration-immutability: PASS (... 147 applied unchanged; 5 new above 169; no collision with origin/feature/v2 (highest 169))`.
13-PLAN: edited in the merge, reverted (315926f5) per the orchestrator (E-64).

### Fix pass 2: items, root cause, fix
| Item | Root cause | Fix |
|---|---|---|
| static/test `ui-policy` mono-font, signout-guard | 11-04 | already fixed in 11-05 (E-62): `npm run ci:ui-policy` PASS; `tests/ci/ui-policy-signout-guard.spec.ts` passes |
| test `guard-actions` canary failures | not a defect: they are the P0-13 canary's EXPECTED failures (`scripts/ci/guard-canary.mjs` copies an unguarded action and requires the spec to fail); the CI log has `guard-canary: PASS (... exited 1 and named ...listCanaryPatients)`. The lane's only real failure was the ui-policy spec (`Tests 1 failed / 9077`). | none |
| e2e `shell/nav-per-role.spec.ts:90` | 11-04 added `/profile/security`, reached from My Profile and the TOTP prompt, not from the nav and not listed | listed in `NOT_IN_NAV` with where it is reached from |
| Vitest `observability/action-names.spec.ts` (merge) | 11-02 and 12B both named their objection action `patients.set_patient_ai_objection` | 12B's consult action is `patients.consult_ai_objection` (FF-15) |
| 12B FF-1 + D-11 for 12A's new entry points | `setAiOptIn`, `setApiEnabled`, `rotateWebhookSecret` were sensitive but had no recent-auth gate | E-67; fails-without: gate stubbed in `setAiOptIn` -> `× password 11 minutes old: 'features/ai/opt-in-action.ts#setAiOpt…' ... AssertionError: {"ok":true,"enabled":false}: expected null to be 'password'`; restored -> passes |
| e2e journey 6 iphone-15 one-off (CI 46279704268, passed on retry) | Error (from the run's trace, `gh run download 46279704268 -n playwright-pr`): `fill reported "E2E Synthetic J6 Med A …" typed, but the field holds "" ({"value":"","readOnly":false,"focused":true,"activeElement":"INPUT","selection":"in the field"})`, the FIRST medicine, field at y=935 in a 393x659 viewport, the diagnosis tap's Server Action POST answered inside the fill window. Same signature as the 09D debug (a22c0637): WebKit `fill` = select/focus evaluate + `Page.insertText`; the text never reached the page. App ruled out: (1) the input is not remounted (the locator stayed attached and focused, same element id), not readOnly, and only `setQuery` writes its value; (2) new spec `tests/e2e/consult/rx-type-after-diagnosis.spec.ts` (@golden) HOLDS the diagnosis command's POST (route interception) and releases it while the name is typed, real keys (half before, half after the release) and `fill` started at the release, field below the fold on phones: 6/6 on desktop-chrome, pixel-7, iphone-15 and 30/30 on iphone-15 (`--repeat-each=15`), the field keeps the whole name, stays focused and offers the "Add" row. Not reproduced: journey 6 iphone-15 `--repeat-each=20` idle `28 passed` (20 runs) and under 7 CPU burners `28 passed (23.4m)`. Verdict: no app defect; a Playwright WebKit insertText loss under CI load. | Test only: the Rx helper scrolls the field on screen before the fill (what a user's thumb does; not a counted action) and records the field's focus/blur/beforeinput/input events (value length only) into the failure message, so a recurrence says whether the text was never inserted or inserted and reset. The server poll added in ae10ebfa is removed again (no app race to wait for). |

### Commands and counts (tool output)
- Merge (before E-69): `npx supabase db reset --local` through `000170_reconcile_11_after_12.sql`; `schema-snapshot: PASS (local: 3499 lines ...)`; `npm run typecheck` clean; `npx eslint .`
  `0 errors, 251 warnings`; `npm run inventory` `0 flagged, 5 noted`; `ci:ai-l1` PASS; `ci:ui-policy` PASS; `assert-no-doc-grep-tests` PASS (737); openapi `--check` and
  `openapi-breaking` PASS; `env-example --check` PASS; `check-auth-config` PASS (41); `workflow-policy` PASS (8). `assert-no-env-files` fails locally only on git-ignored
  `.claude/worktrees/*/.env.*`. pgTAP (`npm run test:pgtap` + `assert-pgtap-report.mjs`): `files=102 tests=11272 passed=11272 failed=0 ... floor=11272 required=102`, `PASS`.
- After E-69 (fresh reset through 000174): `migration-immutability: PASS (... 5 new above 169 ...)`; `schema-snapshot: PASS`; pgTAP `files=102 tests=11272 passed=11272 failed=0`, `PASS`.
- Vitest full (`npx vitest run`, fresh reset, at the merge + fix-pass edits; E-69 edits landed mid-run): `Test Files 4 failed | 454 passed (458)`, `Tests 5 failed | 9080 passed (9085)`,
  1 vitest RPC timeout error. Failures: `action-names` (real, fixed above); `health-probes` + `readiness-probe-db` (expected-migration edited to 000174 mid-run while the DB was
  at 000170) and `hosted-dump-diff` (migration files renamed mid-run): run-time artefacts. Re-run after the E-69 reset of the four plus the affected set (`tests/observability`,
  `tests/auth/{recent-auth-db,recent-auth,sensitive-actions-db}`, `tests/security/{guard-actions,ai-containment}`, `tests/ops/ops-cleanup-db`, `tests/ci/{ui-policy-signout-guard,migration-immutability}`,
  `tests/api/{health-probes,readiness-probe-db}`, `tests/ci/hosted-dump-diff`): `Test Files 30 passed (30)`, `Tests 1466 passed (1466)`.
- e2e (`npm run e2e:build` after E-69), `--retries=0`, desktop-chrome + pixel-7 + iphone-15: journey 06, reminder-consent, journey 10, `shell/nav-per-role`, `patients/profile`,
  `settings/*` (developer secrets with rotate, test ping, reminder settings, team), `consult/scribe` (opt-in/out on /settings/ai): `72 passed (6.8m)`, `22 skipped`, 0 failed.
  `consult/rx-type-after-diagnosis`: `14 passed` (3 projects) and `38 passed` (iphone-15 x15). Journey 6 final (poll removed), three projects: `12 passed (1.9m)`, `2 skipped` (setup included), 0 failed.

### Security-sensitive files
`supabase/migrations/000170..000174` (renamed; 000174's `ops.cleanup`), `lib/auth/sensitive-actions.ts`, `features/ai/opt-in-action.ts`, `features/api-keys/actions.ts`,
`features/webhooks/actions.ts`, `features/patients/{actions,consent}.ts`, `tests/security/guard-manifest.ts`.

## 11-06 M5 cleanup and enforcement

Scope: M5, D-17, X-2 (bundle budgets stay report-only), X-4 (jsx-a11y at error, `no-explicit-any` stays warn); FF-4, FF-6, FF-7, FF-13. No migration.
Decisions E-70..E-76. Commits: e52e0508 (tracer, alone), 2c0c003c (tree), the spec fix and this notes commit after it.

### Changes
- Tracer (e52e0508): `scripts/ui/palette-codemod.mjs` (mapping table in the header, E-70) on `components/settings/developer` only:
  `palette-codemod: changed 137 class(es) in 8 file(s); 0 unmapped`; that directory then had 0 raw-palette and 0 px-font (`window-dialog` there fixed in the tree commit).
- Tree: `palette-codemod: changed 1201 class(es) in 31 file(s); 0 unmapped`; a second run `would change 0 class(es)`. Reports: `evidence/11-06/codemod-{tracer,tree}.json`.
- Codemod mapping summary (both runs, 1,338 classes, target utility: count): text-fg 145, text-fg-secondary 139, bg-surface 114, text-fg-muted 112,
  border-border 104, text-caption 75 (px-font), text-success-fg 60, text-danger-fg 54, border-border-subtle 49, border-border-strong 47, bg-success-bg 36,
  bg-surface-muted 31, border-success-border/30 30, bg-surface-soft 27, bg-danger-bg 26, text-fg-on-accent 25, border-danger-border/30 24, text-warning-fg 24,
  border-accent-border 23, bg-accent-tint 18, text-accent-fg 17, bg-hover 16, border-warning-border/30 15, bg-warning-bg 14, and 50 smaller entries (accent-2
  for purple 14, scrim 4, ring/outline-ring 7, info 4 ...). Unmapped: 0.
- Palette reset: `app/globals.css` first `@theme` starts with `--color-*: initial;` (the scrollbar thumb hex -> `var(--color-mineral-300)`). Checks: every
  colour utility name used in app/components/features/lib resolves to a `--color-*` of globals.css (scratch scan, the only non-colour leftovers are
  `border-b-0`-style widths, `from-image`, `to-bill` and `text-h3`, FF-16); the built CSS (`.next/static/chunks/12-*.css`) has 0 `--color-gray-*`, 0
  `--color-red-*`, 0 `--color-black` and the 10 `--color-mineral-*`.
- ui-policy: every rule `enforce` (E-75); `scripts/ci/ui-policy-baseline.json` all 0.
- window-dialog (E-71), v1 overlays (E-72), jsx-a11y (E-73), orphans and the Modal adapter (E-74), notifications waiver (E-75), FF-6: the v1 record reads
  `getPatientWithVersions`, `readPatientRecord`, `getPatientVisitHistory` deleted from `features/patients/service.ts`; `tests/patients/visit-history.spec.ts`
  deleted (its subject is gone; `patient_history_page` has the pgTAP role matrix and cross-clinic cases, 11-02); `patient-view-audit.spec.ts` keeps the
  `getPatient` cases; `role-rls.spec.ts` "receptionist reads no note" now runs on `readPatientHistory` (the record's read). `view_patient_record` (SQL) stays:
  dropping it needs a migration (FF-17).
- `docs/temp/free-nextjs-admin-dashboard-main` removed (309 files, 24,157 lines).
- New tests: `tests/ci/palette-codemod.spec.ts` (Vitest REQUIRED_FILES +1); `tests/e2e/registers/referral-dialogs.spec.ts` (Refer from the record -> row
  `sent`; register Close loop: Escape writes nothing, Save -> `completed` with the notes, reload shows no Close loop; axe on both dialogs at 360/820/1280);
  `developer-secrets.spec.ts` + webhook delete through the AlertDialog (Keep: row stays, Delete: row gone in DOM after reload and in the table).
  Removed with the Modal adapter: its gallery group, the `modal-adapter` overlays-axe entry and the keyboard "Modal (v1 adapter)" case.

### ui-policy counts (before = HEAD 3875390e, `node scripts/ci/ui-policy.mjs`; after = 2c0c003c)
| Rule | Plan baseline | Before | After | Mode after |
|---|---:|---:|---:|---|
| raw-palette | 3,334 | 1,263 in 39 files | 0 | enforce |
| px-font | 266 | 75 in 18 files | 0 | enforce |
| window-dialog | 27 | 7 in 5 files | 0 | enforce |
| link-wraps-button | 30 | 0 | 0 | enforce |
| arbitrary-color | 2 | 0 | 0 | enforce |
| ai-sdk-import | 0 | 0 | 0 | enforce |
ESLint: before (jsx-a11y at warn) `0 errors`; with jsx-a11y at error 39 errors (no-autofocus 7, label-has-associated-control 24, click-events-have-key-events 3,
no-static-element-interactions 3, heading-has-content 1, plus the use-notifications compiler rule once its waiver went); after `✖ 212 problems (0 errors, 212 warnings)`.

### Orphans (`node scripts/ui/v1-orphans.mjs`; `evidence/11-06/v1-orphans-before.json`)
| File | App importers | Test importers |
|---|---:|---:|
| components/front-desk/legacy-patient-row.ts | 0 | 0 |
| components/patients/age-dob-input.tsx | 0 | 0 |
| components/shell/skeletons/patient-skeleton.tsx | 0 | 0 |
| components/ui/select.tsx | 0 | 0 |
| components/ui/modal.tsx (after the developer modals moved to Dialog, E-72) | 0 | 0 |
After: `v1-orphans: 0 orphan component file(s); 129 roots reach 745 of 745 source files`.
Deletion diff stat (2c0c003c): components 5 files, 267 lines deleted; docs/temp 309 files, 24,157 lines; app/components/features/lib in total `51 files changed,
942 insertions(+), 1584 deletions(-)`.

### Fails-without
- raw-palette at enforce: a scratch `components/zz-scratch-11-06.tsx` with `text-gray-500` (intent-to-add) -> `FAIL raw-palette components/zz-scratch-11-06.tsx:1
  text-gray-500`, `ui-policy: FAIL (1 enforced finding(s))`, exit 1; removed -> `ui-policy: PASS (0 enforced findings)`, exit 0.
- Codemod: an unmapped `text-[19px]` / `bg-mineral-50` exits 1 with `UNMAPPED components/b.tsx:1 ...` (palette-codemod.spec).

### Screenshots (E-76; `evidence/11-06/screens/{before,after}/{360,820,1280}/<id>.png`, 91 each, 2.7 MB each)
g3 set (`screenshot-set.spec.ts`, design-360/820/1280, `--retries=0`): before (HEAD build) `100 passed (5.3m)`, `4 skipped`; after `100 passed (5.2m)`, `4 skipped`
(the spec fails on a serious/critical axe violation in each screen's scope or a horizontal scroll). Pixel diff (> 30 RGB) per screen: largest `owner-billing`
3.8-4.7 % (the v1 reports view: purple UPI icon -> brass accent-2, light borders, the empty text one step darker) and `login` 1280 5.1 % (showcase panel:
10/11 px captions -> 11 px caption, gray -> mineral neutrals); `gallery-overlays` shorter (the Modal adapter group removed); the rest < 2 % (neutral tone
shifts and live data). Checked by eye: same layout and intent, no lost colour (no element rendered without its colour after the reset).
The overwritten 06-08 files were restored (`git checkout` + `git clean` of that directory, 0 changes left).

### Commands and counts (tool output)
- `npm run typecheck` clean; `npx eslint .` `✖ 212 problems (0 errors, 212 warnings)`; `npm run ci:ui-policy` `ui-policy: PASS (0 enforced findings)`;
  `npm run inventory` `0 flagged, 5 noted`; `npm run ci:ai-l1` PASS; `react-compiler-waivers: PASS`; `migration-immutability: PASS (... 5 new above 169 ...)`;
  `doc-grep: PASS (739 test files scanned)`; openapi `--check` and `openapi-breaking` PASS; `env-example` PASS; `auth-policy: PASS (41 ...)`;
  `workflow-policy: PASS (8 workflow(s))`; `assert-no-env-files` fails locally only on git-ignored `.claude/worktrees/*/.env.*` (as before);
  `lib/observability/{client,server}-routes.ts` regenerated, unchanged (no route added or removed).
- Vitest (affected: `tests/security/role-rls.spec.ts tests/patients tests/ci tests/design tests/observability tests/notifications`): `Test Files 83 passed (83)`,
  `Tests 1616 passed (1616)`. The full Vitest run was not done locally (orchestrator: hand back fast; CI runs it).
- e2e (after 2c0c003c, `--retries=0`): referral-dialogs, developer-secrets, design keyboard/overlays and overlays-axe on three projects: first `1 failed, 28 passed`
  (the new spec expected the consult's success view; from the record the dialog closes with a toast: spec fixed), then referral-dialogs `9 passed`.
- Full PR lane once (`npm run stack:recycle`, `npm run e2e:build`, `npm run e2e:pr -- --retries=0`, desktop-chrome incl. `tests/e2e/a11y/*` at 360/820/1280,
  pixel-7, iphone-15, pwa-ipados): `17 failed`, `379 skipped`, `4 did not run`, `1480 passed (1.9h)`; plus `network-block.spec.ts:27` shown as ✘ (its
  `test.fail()` expected failure). Every failure is on the orchestrator's list of pre-existing failures at 3875390e (CI), not caused by 11-06, left for the fix round:
  - `consult/scribe.spec.ts:190` (desktop, pixel-7) and `settings/developer-secrets.spec.ts:86, :117` (desktop, pixel-7): root cause seen in the trace: the
    "Confirm it's you" dialog (E-67 put `setAiOptIn`, key and webhook changes behind `requireRecentAuth`); the specs reuse the setup project's storage
    state, whose password sign-in is older than 10 minutes once the lane has run a while, and never complete the dialog. Suggested fix: after the click,
    wait for the outcome or `[data-reauth-dialog]` and enter the run password. 11-06's new webhook-delete step in `:117` needs the same.
  - `public/{report-view:98, reschedule:46, share-link:26, :50, :139}`: HTTP 429 from 12A's `public.token_ip` limiter (30 a minute per address); the
    public specs all come from 127.0.0.1. Suggested fix: per-test `x-forwarded-for` = `uniqueSyntheticIp()` (`test.use({ extraHTTPHeaders })`), as
    `security/public-token-rate-limit.spec.ts` does.
  - `consult/rx-type-after-diagnosis.spec.ts:59` (pixel-7, iphone-15).
  A draft of both fixes was written and reverted at the orchestrator's request.
- g3 screenshots: see "Screenshots"; overwritten 06-08 and 09B screenshots restored after each run.

### Forward-fix items (11-06)
- FF-16 (low): `text-h3` in `components/settings/{reminder-settings-card,rx-print-card}.tsx` (12A) is not a type-scale token and renders the inherited size; use
  `text-title-3`. Also the v1 legacy props of `Button` (`outline`, `startIcon`/`endIcon`, `loading`), `Field` (`help`/`helpText`), `Badge`, `PhoneInput` stay
  while 96/38/18/4 files import them (E-74): a later sweep.
- FF-17 (low): `public.view_patient_record` (09E-14a) has no caller after FF-6; dropping it is a contract migration (000175 in 11-07, or V2-14).
- `components/queue/checkout-drawer.tsx` keeps its hand-rolled overlay (V2-10 owns it and its waiver).

### Security-sensitive files
None of the D-11/auth/RLS paths changed. Touched near security: `components/settings/developer/*` (dialogs only; actions and `guarded(...)` unchanged),
`features/patients/service.ts` (v1 reads removed; `getPatient` keeps its fail-closed `patient.view` write), `eslint.config.mjs`, `scripts/ci/ui-policy*`.

## 11-07 Review fixes

Scope: every "Fix" row of the 11-REVIEW.md triage, the CI 46326048421 / 11-06 PR-lane e2e failures, FF-15, FF-16, FF-17. Migration
`000175_review_fixes_11.sql` (the only one). Decisions E-77..E-89. Commit 45f2821c (code, tests, migration, registries) and the notes commit after it.

### Per finding (fix / test / fails-without)
| Finding | Fix | Test | Fails-without (red line, rolled back / local edit restored) |
|---|---|---|---|
| A HIGH-1 | `private.recent_auth_ok` / `assert_recent_auth` in `transfer_ownership` (most-sensitive), `change_member_role`, `remove_member`, `api_v1_set_enabled`, `webhook_secret_rotate`, `set_ai_opt_in`, new `api_key_create`, `webhook_subscription_create`; INSERT on `api_keys` / `webhook_subscriptions` and UPDATE(endpoint_url, event_types) revoked (E-77, E-78) | pgTAP `review_fixes_11.test.sql` section 2 (stale password refused, writes nothing; fresh passes; direct INSERT/UPDATE 42501); Vitest `review-fixes-11-db.spec.ts` "HIGH-1" (real GoTrue tokens through PostgREST; after `reauthenticateAction` the new token passes the database: D-11 end to end) | `assert_recent_auth` replaced by a no-op in a copy: `Failed test 18: "change_member_role: an admin grant with an 11-minute-old password is refused"` ... 14 failures (18-20, 24-27, 29, 31, 32, 34, 36, 37, 41) |
| A HIGH-2 | enrolment start/verify behind `requireRecentAuth` (`account.mfa_enrol`, E-80); young-factor rule in TS and SQL (E-77) | Vitest `recent-auth.spec.ts` "11-07 HIGH-2" (pure rule); pgTAP section 1 (factor 2 h old, password 2.5 h / 125 min / 1 min); Vitest "HIGH-2" (GoTrue enrolment on an 11-minute session, aal2 fresh code: app and database refuse; factor 25 h old: both pass); `recent-auth-db.spec.ts` stale cases for start/verify | SQL clause removed: `Failed test 9: "HIGH-2: a factor enrolled 2 h ago with a password 2.5 h old ... gives nothing"`; TS `youngFactorProven` bypassed: `× ... 11-07 HIGH-2 ... → expected { ok: true } to deeply equal { ok: false, method: 'totp' }` |
| A MEDIUM-1 | `auth.reauth.session` (10/600 s) + `auth.reauth.user` (20/600 s), new `session` scope, on `reauthenticate` and `confirmEmailChange` (E-81); browser re-auth = backlog | Vitest "MEDIUM-1" (10 wrong attempts, 11th `rate_limited` with the right password, email confirm limited too, another session passes); pgTAP section 3 (session buckets, token without session_id refused) | limiter call removed: `× ... MEDIUM-1 ... → expected { ok: true } to match object { ok: false, code: 'rate_limited' }` |
| A MEDIUM-3 | counter table + per-minute internal policy + `source` (E-82) | pgTAP section 4 (11th call false, 10 rows `app`, counter = rows after insert and delete) | limit removed in a copy: `Failed test 51: "MEDIUM-3: the 11th event of a user in a minute is refused"`, test 52 |
| A L-2 | demotion gate in the settings service before any write, removal gate in `removeStaff` (target read under RLS), SQL repeats (E-79); Team remove dialog `guarded()` | Vitest "L-2" (stale: refusal with the password step, role AND name unchanged; fresh: demoted); pgTAP demotion/removal cases; `recent-auth-db.spec.ts` case for `removeStaff` | service gate removed: `→ expected [ 'admin|true' ] to deeply equal [ 'admin|false' ]` (the profile update had been written) |
| A L-4 | email via sessionStorage after the purge (E-85) | `tests/pwa/hard-sign-out.spec.ts` (order purge -> remember -> replace /login, no `email=`); J-A7 asserts no email in the URL and the prefilled field | - |
| I M-1 | revalidations dropped (E-86) | `referral-dialogs.spec.ts`: `patient.view` rows = 1 after issuing from the record | (Low-risk; the assertion is the outcome) |
| I M-2 | Documents tab "Document details" (title, type, report date, abnormal, notes) | `patients/profile.spec.ts` "an upload stores the details": imaging + abnormal + date + notes in the row, listed after reload, fields cleared | - |
| I L-1 | idle guard wall-clock deadline checked on return; the page stays covered | J-A7 "back to a hidden record after the deadline with no timer fired" (`page.clock.setSystemTime`, no sleeps); Today-exempt case without `waitForTimeout` | - |
| I L-3 | `from` preset on cursor links (E-89) | `registers/visits.spec.ts`: Previous -> page 1 with no start/end/cursor/preset and no Dates chip | - |
| I L-4 | Settings tab "AI (Preview)" for the owner (E-87) | covered by the settings e2e | - |
| I L-5 | `cv_tenants_update` + `referral_directory_listed` | pgTAP section 5 (one settings bump) | - |
| I L-6 | `reloadPatientAllergies` answers the list only | typecheck + guard manifest | - |
| FF-15/16/17 | E-87 | guard manifest / valid-inputs rows; `review_fixes_09e` `hasnt_function` | - |
| CI e2e | scribe / developer-secrets: own stale device + dialog (E-84); public/*: per-test and per-visit synthetic address after verifying the production address source (E-83); rx-type-after-diagnosis: tile wherever shown (E-88) | the specs themselves | - |

D-11 actions after the database check (the token GoTrue issues after re-auth): password re-auth replaces the cookie session; the retry is a new request with
the new token (fresh `password` amr), which the database accepts (Vitest "HIGH-1" last step, `recent-auth-db.spec.ts` "a password re-entry replaces the stale
session ... the same call then passes", e2e scribe / developer-secrets / J-A11 / team). No action needed a session refresh first.

### Commands and counts (tool output)
- `npx supabase db reset --local` (000175 applied); `npm run db:types`; schema snapshot `--write` 3506 lines, `--check` PASS; `expected-migration` 000175.
- pgTAP full: `Files=103, Tests=11316`, `pgtap-report-gate: files=103 tests=11316 passed=11316 failed=0 ... floor=11272 required=102`, PASS; FLOOR -> 11316
  (11272 + review_fixes_11 55 + api_v1 1 - review_fixes_09e 12), REQUIRED_FILES + review_fixes_11. First full run before the test updates: 14 files failing
  (claims without amr, direct INSERTs, policy/grant lists), all updated as listed in the diff.
- Vitest full (`npx vitest run`, once): `Test Files 3 failed | 456 passed (459)`, `Tests 7 failed | 9101 passed (9108)`: table-matrix.spec targets (INSERT
  rpc_only), sensitive-actions-db (the two enrolment entry points had no case), membership-guard (the sole-owner self-demotion now meets the recent-auth gate
  first in that sessionless service call); fixed, the three files rerun: `Test Files 3 passed (3)`, `Tests 144 passed (144)`. Vitest REQUIRED_FILES +
  `tests/auth/review-fixes-11-db.spec.ts`.
- Static (ci.yml): typecheck clean; `npx eslint .` `✖ 199 problems (0 errors, 199 warnings)`; inventory `0 flagged, 5 noted`; `ci:ai-l1` PASS (after
  the tab label fix: L1-R5 refused a bare "AI"); `ci:ui-policy` PASS (0 enforced findings); doc-grep PASS; migration-immutability PASS (6 new above 169);
  openapi check + breaking PASS; env-example PASS; auth-policy PASS (41); workflow-policy PASS; `assert-no-env-files` fails locally only on the git-ignored
  `.claude/worktrees/*/.env.*` (as before).
- Targeted e2e (three projects, `--retries=0`, scribe + settings + public + registers + profile + auth + rx-type): first `6 failed, 143 passed` (the
  re-auth helper's password locator and the 30 s default timeout; the dialog itself appeared in every case), fixed; scribe + developer-secrets `31 passed`.
- Full PR lane once (`npm run e2e:build`, `npm run e2e:pr -- --retries=0`, after 45f2821c): `1504 passed (1.8h)`, `380 skipped`, 0 failed, 0 flaky,
  0 did-not-run; `network-block.spec.ts:27` shown as ✘ on desktop-chrome and pixel-7 (its `test.fail()` expected failure). The 14 CI failures of run
  46326048421 (scribe:190, developer-secrets x2, public x5, rx-type-after-diagnosis on phones) pass. Overwritten 09B screenshots restored.

### Registries
`000175` in `app/api/ready/expected-migration.ts`; schema snapshot; `types/database.ts`; pgTAP FLOOR 11316 + REQUIRED_FILES; Vitest REQUIRED_FILES;
`tests/authz/table-matrix.ts` (INSERT rpc_only on api_keys / webhook_subscriptions) + `npm run authz:gen` (authz_matrix, authz_completeness, AUTHZ-MATRIX.md);
`definer_functions.test.sql` (api_key_create, webhook_subscription_create, my_totp_factor); `admin_policies.test.sql` (the two INSERT policies gone);
`rate_limits.test.sql` + `lib/rate-limit/policies.ts` (three policies); `lib/db/errors.ts` RECENT_AUTH_REQUIRED; `lib/auth/sensitive-actions.ts`
(`account.mfa_enrol`, `staff.remove` on the recent-auth list); guard manifest / valid-inputs (12B consult objection action removed, reloadPatientProfile
renamed reloadPatientAllergies). No new command (no catalog entry), no route added (observability routes unchanged).

### PO items (for PO-ACTIONS)
- 11-P4 (A MEDIUM-2): decide whether every screen needs aal2 once an owner has enrolled TOTP (today: AUTH §4.6 as written, aal2 for sensitive actions only).
- 11-P3 extension (A L-5 and E-83): on the hosted project check "Secure password change" (`secure_password_change`) is on, and confirm staging/production
  serve the app on Vercel with no proxy or trusted-proxy in front (the public-token limiter trusts the first `x-forwarded-for` entry, which Vercel overwrites).

### Security-sensitive files
`supabase/migrations/000175_review_fixes_11.sql`; `lib/auth/{recent-auth,recent-auth-rules,sensitive-actions,hard-sign-out,idle}.ts`; `lib/rate-limit/policies.ts`;
`lib/db/errors.ts`; `features/auth/{security,security-actions}.ts`; `features/{api-keys,webhooks,settings,staff}/*`; `features/ai/opt-in-action.ts`;
`app/(auth)/login/page.tsx`; `components/shell/idle-guard.tsx`; the edited pgTAP files (claims now carry a fresh password amr).

## 11-07b High re-check fixes

Scope: the one-time re-check of the review Highs after 11-07 (see 11-REVIEW.md "Re-check"). Migration: `000175_review_fixes_11.sql` EDITED in place
(E-90; recent_auth_ok body, section 6 appended), no 000176. Decisions E-90..E-96 (E-77 marked superseded). Commit 90fa3b93 (code, tests, migration,
registries) and this notes commit.

### Per finding (fix / test / fails-without)
| Item | Fix | Test | Fails-without (red line; gates removed inside the rolled-back pgTAP transaction / local edit restored) |
|---|---|---|---|
| 1 HIGH (re-check of HIGH-1): owner/admin invite and resend | `invite_staff` (owner/admin role) and `resend_invitation` (owner/admin invitation) call `assert_recent_auth('sensitive')`; `staff.invite` / `staff.invite.resend` on `RECENT_AUTH_ACTIONS`; inviteStaff gates admin before the limiter; resendInvite reads the invitation role under RLS; DB refusals through `recentAuthRefusalAfterDb`; invite sheet and Resend `guarded()` (E-92) | pgTAP section 7 (stale admin/owner invite refused, nothing written; doctor free; fresh passes; stale resend refused, token_version unchanged; fresh -> 2; doctor resend free); Vitest `recent-auth-db.spec.ts` (two new entries: stale refused with nothing of the body run, fresh passes); `review-fixes-11-db.spec.ts` "11-07b: PostgREST ..." (real tokens: invite admin/owner refused, 0 rows); e2e `team.spec.ts` "D-11 (11-07b)" | pgTAP: `Failed test 49: "11-07b: invite_staff of an admin with an 11-minute-old password is refused"` (also 50, 51, 54-56); app gate disabled: `× ... 'features/staff/actions.ts#inviteStaff' ('sensitive') is refused with RECENT_AUTH_REQUIRED, nothing of its body ran → nothing of the action body ran: expected [ 'rpc:rate_limit_hit', …(1) ] to deeply equal []` |
| 2 MEDIUM: suspend/reactivate owner/admin | `suspend_member` / `reactivate_member` gate owner/admin targets after the lock (claim rolls back); `staff.suspend` / `staff.reactivate` on the D-11 list, database-gated (E-93); Team status dialog `guarded()` | pgTAP (stale admin suspend/reactivate refused, status unchanged; nurse free; fresh passes); Vitest recent-auth-db (stale: only the RPC ran and the status is unchanged; fresh passes); PostgREST case; e2e team D-11 | `Failed test 58: "11-07b: suspending an admin with an 11-minute-old password is refused"` (also 59, 61-63) |
| 3 LOW: webhook re-enable | BEFORE UPDATE OF is_active trigger (E-94); disabling free; no app path or UI writes is_active | pgTAP (disable free; stale re-enable refused, stays false; fresh passes); Vitest PostgREST (stale `.update({is_active:true})` -> `RECENT_AUTH_REQUIRED`, fresh passes) | `Failed test 65: "11-07b: re-enabling a webhook with an 11-minute-old password is refused"`, 66 |
| 4 HIGH-2 residual | 24-hour escape dropped (TS + SQL); `password_totp` step: dialog with password + code, `reauthenticate` signs in then verifies the code on the new session (E-91) | `recent-auth.spec.ts` matrix (25 h and 3-day factors with an older password refused `password_totp`; later password passes; aal1 second device -> `password_totp`; reader maps the message); pgTAP user 107 (3-day factor, 4-day password: refused); Vitest recent-auth-db "11-07b: a device whose session is older than the factor ..." (refusal, password-only refused, wrong password refused, password+code -> aal2, call passes, two events); review-fixes-11-db HIGH-2 (25 h factor still refused by app and DB; `password_totp` proves it; both accept); e2e J-A11 step 4 (dialog text, both fields, role saved, password event) | SQL: `Failed test 12: "11-07b: no 24-hour escape: a factor 3 days old on a session whose password is 4 days old (before the enrolment - 600 s) gives nothing"`; TS: `× ... 11-07 HIGH-2 / 11-07b: a factor counts only with a password no older than 600 s before its enrolment, at any factor age → expected { ok: true } to deeply equal { ok: false, method: 'password_totp' }` |
| 5 GoTrue MFA notices | config.toml `[auth.email.notification.mfa_factor_enrolled]` / `mfa_factor_unenrolled` + templates; auth-policy 6 rows; hosted fixture + spec (E-95) | `auth-config-applied.spec.ts` "11-07b: a factor added or removed straight at GoTrue ...": both Mailpit emails arrive, no code, no link | - |
| 6 perf script | fresh owner sign-in + `api_key_create` (E-96) | ran once (`--calls 1`): api_v1_slots 19.4 ms, api_v1_patient_lookup 13 ms, api_v1_book 30.2 ms (keys created); exit 1 only from the single-sample p95-over-target report line (cold, 1 call); the `cleanup: deleting the register visits failed ... clinical_notes_tenant_visit_fkey` lines are the script's existing cleanup (FF-21) | - |

### Commands and counts (tool output)
- `npx supabase db reset --local`; `npm run stack:recycle` (config: the auth container shows `GOTRUE_MAILER_NOTIFICATIONS_MFA_FACTOR_ENROLLED_ENABLED=true`);
  `npm run db:types` (no diff); schema snapshot `--write` 3508 lines, `--check` PASS.
- pgTAP full: `Files=103, Tests=11336`, `pgtap-report-gate: files=103 tests=11336 passed=11336 failed=0 skipped/todo=0 floor=11336 required=103`, PASS.
  First full run: 7 failures (admin_policies 15, 18; invitations_v2 21, 25, 44: owner admin invites in claims without amr; definer_functions 1, 2: the new
  trigger function unclassified); fixed (fresh password amr in those helpers' claims; one `internal` row). FLOOR 11316 -> 11336 (+20 review_fixes_11).
- Vitest affected (`tests/auth tests/security tests/settings tests/staff tests/webhooks tests/authz tests/api/webhooks-outbox.spec.ts tests/integration/auth
  tests/jobs/{email-invite-handler,enqueue-webhook-rpc-db,claim-grants-db}.spec.ts tests/subscriptions/lock-enforcement.spec.ts tests/ci`):
  `Test Files 2 failed | 125 passed (127)`, `Tests 3 failed | 3192 passed (3195)`: `tests/ci/auth-config-hosted.spec.ts` (2: the hosted fixture lacked the
  6 new fields, "6 missing") and `tests/staff/invite-dedupe-role.spec.ts` (claims without amr); fixed; rerun with the suspend change
  (`tests/ci/auth-config-hosted.spec.ts tests/staff tests/auth/{recent-auth-db,review-fixes-11-db,recent-auth}.spec.ts`): `Test Files 8 passed (8)`, `Tests 93 passed (93)`.
- Static (ci.yml): typecheck clean; `npx eslint .` `✖ 199 problems (0 errors, 199 warnings)`; inventory `0 flagged, 5 noted`; `ci:ai-l1` PASS; `ci:ui-policy`
  PASS (0 enforced findings); doc-grep PASS; migration-immutability PASS (6 new above 169); openapi + breaking PASS; env-example PASS; auth-policy PASS (47);
  workflow-policy PASS; local-drift PASS; guard-canary PASS; db:types no diff; `assert-no-env-files` fails locally only on `.claude/worktrees/*/.env.*` (as before).
- e2e (`npm run e2e:build`; team, J-A2, J-A6, J-A11, join-invite, security-page, developer-secrets; desktop-chrome, pixel-7, iphone-15, `--retries=0`):
  `38 passed (9.1m)`, `3 skipped`, 0 failed, 0 flaky.
- Lane row `npm run perf:latency -- --grep save.O.suspend`: calls 5 / 5, depth 4 / 4 (ceiling 5 / 4, unchanged), 1008 / 1035 ms (over the 500 ms
  report-only target, as in 11-03).

### Registries
000175 (unchanged number; `expected-migration` already 000175); schema snapshot; pgTAP FLOOR 11336 (REQUIRED_FILES unchanged); `definer_functions.test.sql`
(`private.webhook_subscriptions_reenable_guard` internal, no grantee); `lib/auth/sensitive-actions.ts` RECENT_AUTH_ACTIONS + staff.invite, staff.invite.resend,
staff.suspend, staff.reactivate; `supabase/auth-policy.json` + `lint-fixtures/auth-policy/hosted-staging.json`. No new action, route, command or P0001 reason
(RECENT_AUTH_REQUIRED exists); guard manifest unchanged (no entry point added or removed; the four already carry `sensitive`).

### Forward-fix
FF-19, FF-20 (see "## Forward-fix items"). FF-21 (low): `scripts/perf/command-latency.ts` cleanup cannot delete register visits that hold clinical notes
(`clinical_notes_tenant_visit_fkey`); pre-existing, local-only data left behind.

### PO items
- 11-P3 extension: on staging/production turn on Authentication > Emails > Security notifications "MFA method added" and "MFA method removed" with the
  subjects and bodies of `supabase/templates/mfa_factor_{enrolled,unenrolled}.html` (auth-policy rows `notification_mfa_factor_*`); they reach users only
  after FF-19 (the send-email hook route drops these types today).

### Security-sensitive files
`supabase/migrations/000175_review_fixes_11.sql`; `lib/auth/{recent-auth-rules,sensitive-actions}.ts`; `features/auth/{security,security-actions}.ts`;
`features/staff/actions.ts`; `components/auth/reauth-dialog.tsx`; `components/settings/team/{invite-sheet,team-view}.tsx`; `supabase/config.toml`;
`supabase/auth-policy.json`.
