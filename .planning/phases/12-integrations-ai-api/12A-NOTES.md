# V2-12A execution notes

Executor: Claude (CTO delegate, PO deadline 6 Dec 2026). Branch `v2/phase-12a-api-messaging` off `feature/v2` 29551811 +
`v2/phase-12-plans` (the plan). PO rulings applied: C-1 = Resend through UAT, SES after go-live (PO 13 Nov, overrides the
planner's SES-now recommendation); C-2 and C-3 accepted as recommended.

## Local stack: a second, parallel Supabase stack (worked)

V2-11 runs at the same time in the main checkout on the default stack (54321/54322, e2e 3100). This lane ran its own stack
from its git worktree:

- `supabase/config.toml` (local only, `git update-index --skip-worktree`): `project_id = "clinicos12a"`, every port +1000
  (`[api] 55321`, `[db] 55322` + `shadow_port 55320`, `[studio] 55323`, `[inbucket] 55324`, `[analytics] 55327`,
  `[db.pooler] 55329`). `npx supabase start -x studio,edge-runtime,logflare,vector,imgproxy,supavisor` from the worktree
  starts containers named `supabase_*_clinicos12a`; `db reset --local`, `stop`, `gen types --local`, the schema snapshot
  (`docker exec supabase_db_<project_id>`) and `stack:recycle` all follow the project id.
- Test lanes: every Vitest/pgTAP/Playwright command is prefixed with
  `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321 SUPABASE_URL=http://127.0.0.1:55321 MAILPIT_API_URL=http://127.0.0.1:55324`
  (the loader fills only unset names, so the shell wins and the loopback guard still checks it); the run lock is keyed on
  host+port, so the two lanes never block each other.
- Hard-coded constants patched locally (skip-worktree, never committed): `tests/setup/test-env.ts`
  (`LOCAL_MAILPIT_API_URL` 55324, `E2E_PWNED_RANGE_PORT` 4101, `E2E_TURNSTILE_VERIFY_PORT` 4102) and
  `tests/e2e/support/app-env.ts` (`E2E_PORT` 4100, `LOCAL_SUPABASE_URL` 55321).
- Memory: the VM (31 GB) ran both stacks with room to spare.
- Forward-fix (done in 12A, PO coordinator request): the constants read `CLINICOS_LANE_PORT_OFFSET` (a multiple of 100,
  0..9000; unset = the defaults 54321/54324/3100-3102). A parallel lane now only edits its own `supabase/config.toml`
  (project_id + the same +offset ports, skip-worktree) and prefixes commands with `CLINICOS_LANE_PORT_OFFSET=1000`;
  `loadTestEnv` then fills `NEXT_PUBLIC_SUPABASE_URL`/`SUPABASE_URL`/`MAILPIT_API_URL` for that stack (`tests/setup/lane-offset.spec.ts`).

## 12A-01 zod 4, Dependabot, audit

- zod 3.25.76 -> exact pin `4.6.7` (latest at install). `npm install zod@4` hung (arborist, 100% CPU for 12 min) on the
  AI SDK v4 peer range `zod ^3`; resolved with `overrides` pinning `zod` to `$zod` for `ai` and the five `@ai-sdk/*`
  packages (removed with them in 12B-01). The AI path is off (`AI_ENABLED` false) and mocked in every lane.
- Breaking edges met in this codebase (tracer = `npm run typecheck`, 22 errors):
  - `z.string().uuid()` is strict RFC 9562 in zod 4 (version/variant nibbles): synthetic ids such as
    `00000000-0000-0000-0000-000000000001` would be refused. Decision: every `.uuid(` -> `.guid(` (zod 3's shape rule; no
    behaviour change). 139 sites, mechanical.
  - `z.record(v)` -> `z.record(z.string(), v)` (5 sites).
  - `errorMap: () => ({ message })` and `required_error`/`invalid_type_error` -> `{ error: "..." }` (5 sites).
  - `error.errors` -> `error.issues` (1 site).
  - `lib/env.ts` shape error map -> `z.core.$ZodErrorMap` with the zod 4 issue codes (`invalid_value`, `invalid_format`,
    `issue.input`); messages unchanged and value-free.
  - A transform after `.optional()` no longer keeps the key optional in the output type: `optionalGstin`,
    `optionalIndianPhone` end in an outer `.optional()` (same runtime result: undefined stays undefined).
  - `ZodIssue.path` is `PropertyKey[]` (symbols): `toFieldErrors` and `check-ops-report` stringify.
- Proof: `tests/errors/zod4-mapping.spec.ts` (10 representative invalid inputs: first message + field path equal to the
  zod 3 output, which is one of our own fixed strings in each case; plus the guid and optional-helper cases and the
  value-free env messages).
- Audit: `npm audit --omit=dev` -> 1 high (jsondiffpatch GHSA-j4fx-xxwh-2485 via `ai@4`), allow-listed until 2026-12-06
  (owner 12B-01, which replaces the AI SDK); the zod 3 waiver GHSA-mrhx-c7xc-m3w5 is removed (fixed). `node
  scripts/ci/audit-gate.mjs`: PASS.
- `.github/dependabot.yml`: npm weekly (Monday IST), minor+patch grouped, majors one PR each; GitHub Actions monthly;
  target `feature/v2`.
- Full `npx vitest run --retry=0` once on zod 4 (second stack): 8853 passed, 12 failed in 8 files, none zod-related:
  `readiness-probe-db` (12A-02's migration file appeared mid-run), `diagnostics-script` / `hosted-dump-diff` /
  `backup-roundtrip-db` / `restore-guards` (local tooling: the default container name/port and the `age` binary, absent
  on this lane), `e2e-app-env` (asserts the 3100/54321 constants this lane patches locally), `auth-config-applied` /
  `password-auth` (GoTrue mail to this lane's Mailpit). CI runs the whole suite on the default ports and is the authority.
  `tests/errors/zod4-mapping.spec.ts` 13/13 and `tests/config/env-schema.spec.ts` 289/289 pass. typecheck 0 errors,
  eslint 0 errors.

## 12A-02 Postgres rate limiter and idempotency keys (000160_rate_limits_idempotency)

Decisions (one line each):
- Closed-list form: callers pass the policy name only (`public.rate_limit_hit(p_policy, p_key DEFAULT NULL)`); window and limit
  come from `private.rate_limit_policies()` (the plan's `(bucket, key, window_s, limit)` signature would let a caller pick its own limit).
- Keys of `user` and `tenant` policies are derived in SQL (`auth.uid()`, `authz.full_tenant_ids()`) and a caller key is refused:
  with a caller-supplied key any member could fill another user's bucket (targeted denial of service).
- `ip` keys are accepted only in IPv4/IPv6/`unknown` shape (64 chars max) so the public function is no general-purpose write path.
- Internal policies (`api.key`, `api.tenant`) are refused by the public function; `private.rate_limit_hit_key` (no API grant) serves
  every policy for the 12A-05 definer API RPCs.
- Policy names: `api.key` 120/min, `api.tenant` 600/min, `ai.user` 10/min, `ai.tenant` 60/min, `search.patients` /
  `search.medicines` / `search.terminology` 120/min each, `public.token_ip` 30/min, `invite.tenant` 20/hour,
  `session.status` 60/min, `palette.user` 60/min. One bucket per search surface (diagnoses + substances share
  `search.terminology`) so a doctor typing in the Rx and diagnosis typeaheads does not starve one from the other; the
  status poll and the palette have separate buckets so palette typing never makes the poll answer 429.
- Fixed windows aligned to the epoch; the key is stored as `sha256(bucket || LF || key)` (no pepper: rows live at most a day, and
  anyone who can read the table can read a pepper too; IPv4 hashes are brute-forceable, accepted for 1-day rows).
- No extra index on `window_start` / `created_at`: the daily `ops.cleanup()` scan of small, 1-day tables is cheaper than an index
  write on every hit.
- Fail mode when the limiter call fails: `open` (with a `ratelimit.unavailable` warning) for the staff searches, the palette and the
  status poll (behind a session and a permission; a DB hiccup must not block the clinic's day), `closed` for the public token
  routes, invitations and AI (anonymous, or sends/costs something). Fail-closed answers as limited (Retry-After 60).
- Public token pages (`/r/<token>`, `/reschedule/<token>`, `/reports/view`) are limited in `proxy.ts` (only the proxy can answer
  a page with a real 429 + `Retry-After`; a page component cannot set its status), before any session work, by raw or normalised
  path; their API routes count in the same `public.token_ip` bucket inside the handlers (before the token is read). The 429
  page is a fixed self-contained HTML document (no token, clinic or patient detail).
- Client address: first `x-forwarded-for` entry, then `x-real-ip` (Vercel sets both and overwrites client values); anything not
  address-shaped is `unknown` (one shared bucket, still limited). Residual: off Vercel the header is client-controlled.
- `/api/session-status` keeps its three Supabase calls (latency ceiling `bg.session-status`: 3 calls, depth 3): the hit and the
  access-level read are one RPC, `public.session_status_check(p_tenant)` (authenticated; answers exactly what
  `my_tenant_access` answers plus `allowed`/`reset_at`). A 429 there is "unknown" to the client (never a sign-out).
- The invitation limit covers both sends (`inviteStaff` and `resendInvite`), counted after the permission check, before any
  write; its message names the hour ("This clinic has sent too many invitations in the last hour. Try again later.").
- The palette action answers `{ ok: false }` over its limit (the group stays empty), like any other refusal.
- `lib/api/rate-limiter.ts` (in-memory, per instance) stays: the old `/api/v1` routes still import it; deleted in 12A-05 with
  those routes (API v1 is limited inside its RPCs there).
- Idempotency: `(principal, key)` primary key, 24 h; claim = NULL (fresh) / stored `{status, response, replayed}` / IDEMPOTENCY_MISMATCH
  (another hash, or a claim still open); a key older than 24 h is freed at claim time even before cleanup; complete never overwrites.
  An open claim found after waiting is IDEMPOTENCY_MISMATCH (as `private.command_claim`), not a new code.
- Two-instance proof uses `search.patients` (limit 120, 2 x 70 parallel hits -> exactly 120) instead of a test-only policy, so the
  closed list holds production policies only.
- Test isolation: Vitest calls of the public token routes send a fresh synthetic RFC 3849 address per request
  (`tests/helpers/rate-limit.ts` `publicTokenRequest`; the guard engine likewise), so no file shares a bucket.
- Guard manifest: route rows gain `rateLimit`; actions (string guards) use `ACTION_RATE_LIMITS`; `D14_RATE_LIMITED_ROUTES` /
  `D14_RATE_LIMITED_ACTIONS` are the D-14 list. `tests/security/rate-limit-guard.spec.ts` fails a listed surface without its
  policy and proves each one answers 429 / refuses with its bucket filled (and not with it cleared).
- Log event is `ratelimit.unavailable` (the logger's event pattern allows no `_` in the first segment; `rate_limit.*` would be
  written as `log.invalid_event`, caught by tests/rate-limit/limit.spec.ts).
- Guard world: `tests/security/guard-actions.spec.ts` empties tenant A's `invite.tenant` bucket before each leg (its legs send more
  than 20 invitations an hour from one clinic); the limit itself is proved in rate-limit-guard.spec.ts.

Fails-without (High: limiter bypass with parallel instances), local DB only: `private.rate_limit_hit_key` replaced (psql
`CREATE OR REPLACE`) by read-then-write (`SELECT count`, then `INSERT ... ON CONFLICT DO NOTHING` or `UPDATE SET count = read + 1`,
with a 5 ms `pg_sleep` between read and write to widen the race window) -> `tests/rate-limit/two-instances-db.spec.ts`:
`× 2 x 70 parallel hits at a limit of 120: exactly 120 allowed — expected [...] to have a length of 120 but got 140`. Restored with
`supabase db reset --local`; the test passes again (exactly 120 allowed, 20 refused, one window).

Runs (local stack clinicos12a, --retry=0): full pgTAP lane 89 files / 10310 tests PASS (gate PASS, floor 10310); new Vitest specs
37/37; affected suites (tests/api, security, rate-limit, auth, patients, terminology, scheduling, staff, integration/auth, pwa,
observability, messaging, jobs + touched files) 4462 tests: all pass after the fixes except 7 tests in
tests/integration/auth/{password-auth,auth-config-applied}.spec.ts, which fail identically in the orchestrator's baseline run
before this change (Mailpit/GoTrue in this lane).

## 12A-03 Messaging governance and consent v2 (000161_messaging_governance_consent)

Affected-test grep (`enqueue_message|communication_queue|consent_records|whatsapp_opt_out|governance|message_params_ok|message_templates|
register_and_book|step_enqueue|cancel_visit|reschedule_visit` over tests, supabase/tests, scripts): 78 files; the ones that needed edits are
listed under "Tests changed".

Signatures:
- `private.message_governance(p_tenant uuid, p_patient uuid, p_purpose text, p_message_type text, p_channel text, p_at timestamptz)
  RETURNS TABLE (decision text, reason text, send_at timestamptz)`; decision `allow | defer | block`; `p_purpose NULL` = the type's purpose.
- `private.consent_state(p_tenant uuid, p_patient uuid, p_purpose text) RETURNS text` (`granted | withdrawn | none`, latest wins).
- `public.record_consent(p_tenant_id uuid, p_patient_id uuid, p_purpose text, p_status text, p_notice_version text, p_evidence text,
  p_client_request_id uuid, p_language text DEFAULT 'en', p_channel text DEFAULT NULL) RETURNS jsonb`
  `{consent_id, purpose, status, recorded_at, replayed, versions}`.
- Also: `public.consent_snapshot(p_tenant_id, p_patient_id)` (INVOKER read, per purpose), `public.record_patient_reply_opt_out(p_system_actor,
  p_queue_id)` (service role), `private.message_claim_check(communication_queue)`, `private.patient_is_restricted(tenant, patient)`,
  `private.messages_sent_this_month(tenant, at, tz)`, `private.message_params_ok(params jsonb, rules jsonb)`, `ops.message_type_policies`.

Reason codes (fixed; `lib/messaging/block-reasons.ts`): block `TYPE_UNKNOWN`, `CLINIC_LOCKED`, `PATIENT_RESTRICTED`, `OPTED_OUT`,
`CONSENT_WITHDRAWN`, `CONSENT_MISSING`, `QUOTA_EXCEEDED`; defer `QUIET_HOURS`. Check order is the list order (in_app first: always allow).
Enqueue: block -> no row, `{id: null, status: 'blocked', reason, deduped: false}`; defer -> row with `next_retry_at = send_at` (the job's
run_at follows). Claim: block -> row `cancelled`, `error_message = 'governance:<REASON>'`, nothing returned; defer -> `next_retry_at = send_at`,
nothing returned (the message.send handler is unchanged: it reads the row state and finishes or defers the job).

Fixed staff copy per reason (send results of Rx, lab report, referral letter, receipt, consultation documents):
- OPTED_OUT: "The patient asked not to receive WhatsApp messages. Nothing was sent." (the 09C-06a text, now one constant)
- CONSENT_WITHDRAWN: "The patient withdrew consent for these messages. Nothing was sent."
- CONSENT_MISSING: "The patient has not agreed to these messages. Nothing was sent."
- PATIENT_RESTRICTED: "Messages to this patient are restricted. Nothing was sent."
- CLINIC_LOCKED: "Messaging is paused while the clinic's subscription is inactive. Nothing was sent."
- QUOTA_EXCEEDED: "This month's message limit is reached, so automated messages are paused."
- TYPE_UNKNOWN: "This message cannot be sent. Nothing was sent."
- QUIET_HOURS (deferred, not blocked): "Queued for the end of the clinic's quiet hours." (exported; no staff surface sends an automated type yet)
- DLR urgent note (no phone): "A WhatsApp appointment message could not be delivered to a patient. Check the patient's number in the schedule.
  Reason: <code>".

12A-04 hand-off:
- `ops.message_type_policies` already has `appointment_reminder` (purpose appointment_communications, automated, consent_required): consent is
  required, quiet hours defer it, the quota blocks it at the limit (D-8). 12A-04 adds only the `ops.message_templates` row (its param_rules must
  cover every param; the reminder template has request_roles `{}` so it could even use fixed_text) — message_governance.test.sql inserts a
  stand-in row `ON CONFLICT DO NOTHING`, so 12A-04's real row wins.
- Claim re-check extension point: `private.message_claim_check(p_row public.communication_queue)` — step 1 governance, step 2 "per-type checks"
  (comment marks the spot). 12A-04 `CREATE OR REPLACE`s this function only (same signature) and adds: `IF p_row.message_type =
  'appointment_reminder' AND NOT (visit p_row.appointment_id still booked/confirmed AND scheduled_at = the reminder's) THEN RETURN block
  'VISIT_CHANGED'` (add the code to block-reasons.ts). The claim itself needs no change.
- `tenant_messaging_config.reminder_windows_h int[] NOT NULL DEFAULT '{24,2}'` (CHECK: 1..2 distinct values, each 1..48, inline so members
  can write the table) and `reminders_enabled boolean NOT NULL DEFAULT true`. Time zone: `public.tenants.timezone`.
- D-8 owner banner (quota reached) not built here: it belongs with the reminders UI (12A-04 settings) — `private.messages_sent_this_month`
  is the count to show.

Template parameter rules (04 L-B): `ops.message_templates.param_rules jsonb` = `{"<param>": {"source": "<source>", "max": <1..1024>}}`, exactly
the names in `params` (CHECK `private.message_param_rules_valid(params, param_rules, request_roles)`). Sources: `patient_name`, `doctor_name`,
`clinic_name`, `record_label` (a record's own title/name column), `datetime`, `amount`, `invoice_number`, `link`, `fixed_text` (system copy;
refused on a member-callable template). Shapes: names/labels/datetime one line, no `http(s):`/`www.`; datetime has a digit; amount
`^[0-9][0-9,]*(\.[0-9]{1,2})?$`; invoice_number `^[A-Za-z0-9/_-]+$`; link `^https?://\S+$`; empty/null pass. Enforced in
`enqueue_message_internal` (every path); the request path keeps its 256-char generic bound too. Names max 200 (the command steps already
`left(...,200)`, so a long name can never fail a booking), labels 100, datetime 40, amount 20, invoice 40, link 512, fixed_text 100/1024.

Decisions (one line each):
- `record_consent` takes `p_tenant_id` first (the 09E shared rule; the plan's signature omitted it) and `p_client_request_id` (V2-07 replay).
- Purpose CHECK added `NOT VALID` with the legacy values (global, data_sharing, teleconsultation) so no stored row (hosted test DB) can block the
  migration; record_consent accepts only the five v2 purposes and staff_attestation.
- `recorded_by` became nullable with CHECK `recorded_by IS NOT NULL OR evidence = 'patient_reply'`; the trigger forces auth.uid() for a session
  (and refuses any evidence but staff_attestation from a session), sets NULL for patient_reply; a session-less writer (service role, fixtures)
  keeps its value. The 05-11b test now asserts the forced value instead of ACTOR_INVALID.
- Direct INSERT on consent_records (RLS patients:edit) kept, not revoked: the referral flow and fixtures still write it; it is safe now that
  recorded_by is forced. Revoking it (record_consent only) is a V2-13 hand-off with the rights UI.
- Legacy reads: `global` reads as treatment, `data_sharing` as referral_history_sharing (consent_state, consent_snapshot, getCurrentConsent).
  The current consent card keeps working: its switch grants treatment + referral_history_sharing and, on withdrawal, also withdraws
  appointment_communications + document_sharing_via_link (the card says outbound messages stop). The reminder opt-in is never granted by it.
  The card's free-text notes are no longer stored (fixed fields only).
- Consent required only for opt-in purposes of automated types (appointment_reminder); an explicit withdrawal of a purpose blocks every message
  of that purpose, staff-initiated included (Rx link after "document sharing" withdrawn).
- Automated today: `appointment_reminder` only; booking/reschedule/cancel confirmations, SMS fallbacks, bot replies and every document link
  are staff/patient-initiated (D-6: no quiet hours, not stopped by the quota).
- OPTED_OUT applies to WhatsApp only (the column's meaning); the STOP reply also withdraws appointment_communications, which blocks SMS too.
- Quota: counted from `communication_queue` (WhatsApp/SMS sent|delivered|read this calendar month in the clinic zone) instead of the never-
  maintained `messages_sent_this_month` column; concurrent claims at the boundary may overshoot by the claims in flight (fair-use, accepted).
- `CLINIC_LOCKED` = `billing_internal.tenant_access_level(tenant, now()) <> 'full'` (onboarding clinics too). A patient of another clinic, or
  missing, reads as PATIENT_RESTRICTED. `patient_is_restricted` also treats `erased_at IS NOT NULL` as restricted.
- The claim locks the row (`SELECT ... FOR UPDATE`) before the re-check so two claimers cannot both pass; it still claims only due
  pending/failed rows with the unchanged actor rule.
- Command steps return `enqueued = (id IS NOT NULL)` plus the reason, so register_and_book / reschedule_visit / cancel_visit keep their result
  shape and a blocked message never rolls the command back (pgTAP case 4). System callers (bot replies, patient self-service, SMS fallback)
  get a non-throwing blocked result; staff callers turn it into the fixed copy.
- Registration checkbox atomic with the patient: `appointment_reminders_consent` in the patient payload; `patient_input_normalize` was
  renamed `patient_input_normalize_base` and wrapped (no copy of the 000098/000118 body), `step_create_patient` records the grant (covers
  register_patient, register_and_book, enqueue_walk_in). Booking sheet (existing patient, only while nothing is recorded) and the patient
  record use `ReminderConsentControl`, which records immediately through `recordReminderConsent` (one request id per click via useCommand).
- The Rx share keeps its 09C-06a early opt-out read (it avoids minting a share link that would never be sent); the decision is SQL's.
- STOP: exact words only ("stop", "stop reminder(s)", trailing ./! allowed); routed via replyMsgId + same-number check (AR-L1); honoured
  even when the clinic is not full; no bot reply is queued; a repeat adds no record.
- Unmatched bot replies (`enqueue_unmatched_reply_system`, no patient, no queue row) are not governed (nothing to decide; unchanged).
- grants.test.sql unchanged (no new public table); the new ops table has RLS on and no API grant (asserted in consent_v2.test.sql).

Fails-without (High: message to an opted-out patient), local DB only: `public.communication_queue_claim` replaced (psql `CREATE OR REPLACE`)
by the 000035 body without the re-check -> `tests/messaging/governance-db.spec.ts`:
`× tracer: ... cancelled at claim, never sent — expected [ { channel: 'whatsapp', …(4) } ] to have a length of +0 but got 1` and
`× MSW contract ... — expected { Object (status, retryCount, ...) } to match object { status: 'cancelled', …(1) }` (2 failed). Restored by
re-applying the 000161 function body; the spec passes again (2/2 at that point).

More decisions found while running:
- `consent_records.recorded_at` default is now `clock_timestamp()`: two records in one transaction (the card's switch, pgTAP) ordered by the
  random id tie-break otherwise (consent_v2 "latest wins" failed intermittently with `now()`).
- record_consent refuses a soft-deleted or erased patient like a foreign one (P0-13 AR-L6, tests/security/cross-tenant-refs.spec.ts).
- definer_functions access classes: record_consent `refuses` (needs the full clinic), record_patient_reply_opt_out `neutral` (a STOP is
  honoured at any access level).
- ReminderConsentControl shows the new state at once and puts it back if the write fails (a box that changes only after the round trip reads
  as broken; Playwright's uncheck caught it).
- Note for the orchestrator: the deletion of lib/messaging/governance.ts was staged in the shared index when f89f97da was committed, so it
  landed in that commit; the 12A-03 commit has the rest.

Runs (local stack clinicos12a, --retry=0 / --retries=0):
- pgTAP lane: 91 files, 10398 tests PASS; `assert-pgtap-report.mjs` PASS (floor 10398, required 91). message_governance 56/56, consent_v2 32/32.
- Vitest tests/messaging tests/jobs tests/patients: 50 files, 683 tests; 2 failures (enqueue-message-rpc-db: the result shape and the 256-char
  ok case over the new 200 name rule) fixed, file rerun 24/24 + governance-db 2/2.
- Vitest grep hits (tests/api/readiness-probe-db, authz, compliance, consultation parity, dpdp, integration/calendar, ops, referrals,
  scheduling, security, subscriptions/lock-enforcement, visits, components, front-desk): 91 files, 2314 tests; 2 failures fixed
  (dpdp-rights global toggle -> v2 purposes; cross-tenant-refs erased patient -> record_consent refuses), rerun with governance-db (3 tests,
  STOP included), two-way-bot, msg91-webhook, compliance/consent: 6 files 66/66. tests/ops/{backup-roundtrip-db,restore-guards}.spec.ts fail
  to load: `age is not installed` (environment, unrelated).
- typecheck clean; `npx eslint .` 0 errors; `npm run inventory` 0 flagged; ci:ui-policy and ci:ai-l1 PASS; schema snapshot --check PASS.
- e2e (`npm run e2e:build` then desktop-chrome + pixel-7): reminder-consent.spec.ts (new, both cases, axe 360/820/1280 on the register sheet
  and the record's reminder card), journeys 03/04/05, tests/e2e/today: 71 passed, 11 skipped (project skips), 0 failed.

Tests changed: actor_bindings_audit.test.sql (forced recorder), definer_functions.test.sql (registry), outbox-queue.spec.ts (governance.ts
cases removed), enqueue-message-rpc-db.spec.ts (result shape, rule cases), backfill/replay-job/review3-fixes DB specs (narrow the result
union), msg91-webhook.spec.ts (note without phone), two-way-bot.spec.ts (STOP parsing), dpdp-rights.spec.ts (v2 purposes).

## 12A-04 Appointment reminders (000162_appointment_reminders)

Built: `public.appointment_reminders` (unique `appointment_reminders_once (visit_id, window_h, scheduled_at)`, RLS select appointments:view, no
tenant writes); `private.reminder_due_at` (D-7); `private.produce_appointment_reminders(p_now, p_limit)` + service-role entry
`public.reminder_scan_system(p_now, p_limit)`; `ops.enqueue_reminder_scan()` + pg_cron `reminder-scan` `*/5 * * * *` (dedupe
`reminder-scan:<YYYYMMDDTHHMI UTC>`), `ops.ensure_schedules()` now ten schedules; `private.message_claim_check` replaced (same signature):
VISIT_CHANGED / REMINDERS_OFF for appointment_reminder; trigger `communication_queue_follow_reminder` mirrors the queue outcome on the
reminder; `ops.message_templates` row `appointment_reminder` (five params, system template); `lib/jobs/internal/handlers/reminder-scan.ts`
(registered); reminder card on /settings/clinic (owner/admin) with the D-8 quota notice.

Decisions (one line each):
- Windows come due only inside a 30 min lookback (`due_at in (p_now - 30 min, p_now]`): a window missed by more (runner down, or booked late)
  is not sent late; the scan runs every 5 min, so six scans see each window.
- A window is skipped when the visit was created after it came due (`created_at <= due_at`): no reminder minutes after the booking message.
  A reschedule keeps created_at, so a reschedule inside a window's lookback can still get that window (accepted: rare, and correct time).
- D-7 drop rule compares with the next window's nominal time and drops on equal (`>=`), so {4,2} never sends two reminders at 08:00.
- Skipped rows are written for governance blocks (CONSENT_MISSING, OPTED_OUT, QUOTA_EXCEEDED, ...) and for NO_MOBILE (no usable Indian mobile)
  and refused input (the enqueue's P0001/P0002 code, e.g. INPUT_INVALID for a clinic name with a link); a skipped window is never retried.
  Locked clinics (access level not full) and clinics with reminders off get no row at all, as the plan says.
- Status set gained `failed` (queue row dead-lettered: reason DELIVERY_FAILED) next to queued|sent|skipped|cancelled; `updated_at` added.
- Outcome follows the queue row through an AFTER UPDATE OF status trigger (definer) instead of writing from the STABLE claim check, so a
  governance cancel at claim (opted out after queueing) is mirrored too; reason = the `governance:<REASON>` code.
- The claim check also refuses a reminder queue row with no reminder record (fail closed) and, new code, REMINDERS_OFF when the clinic
  switched reminders off after queueing (a clinic that turns them off expects none to go).
- ON CONFLICT DO NOTHING without a target: the unique constraint is the one control (a target would turn "constraint dropped" into an error,
  not a duplicate), and the fails-without drops exactly it.
- Concurrency proof is in Vitest (`tests/jobs/reminder-scan-db.spec.ts`, two psql sessions, A holds its transaction in pg_sleep until B has
  started) because pgTAP runs in one transaction; pgTAP covers the sequential re-run.
- Handler bound 20 s with an 18 s batch budget (not 25 s): the runner's pass is 25 s and starts a job only while bound + 1.5 s margins fit.
- `reminder_scan_system` accepts p_now within -1 day..+3 days of now() (time travel for the specs, never an arbitrary instant); service role
  only, `auth.uid()` must be null.
- Params: first name = first word of full_name ("there" if empty), clinic = tenants.name ("your clinic"), date `FMDD Mon YYYY` and time
  `FMHH12:MI am` in tenants.timezone, doctor = membership full_name with the booking message's "Dr." rule ("your doctor" if empty).
- Message dedupe key `reminder:<reminder id>`; created_by NULL (system); run at due_at (the claim re-check governs the send time again).
- Settings: direct upsert of tenant_messaging_config under its clinic:manage RLS (the 09C-04 Rx print pattern), audit
  clinic.settings.update {fields_changed: [reminder_settings]}; sensitive-action entry clinic_settings.reminders; no definer command.
- D-8 banner lives on the reminder card (owner/admin see it on /settings/clinic); the count is read through RLS with the same filter as
  private.messages_sent_this_month (no new RPC). A shell-wide owner banner would add a read to every page: not done (latency lane).
- Brand strings: every WhatsApp template footer "ClinicQ Health Services"/"ClinicQ Pediatrics" -> "Reply STOP to opt out" (STOP is honoured
  since 12A-03); doc comments and msg91 script banners lose "ClinicQ". The webhook ping text "ClinicQ Developer Settings" lives in applied
  migrations and the API v1 surface (12A-05, X-ClinicQ-Signature ruling): left to 12A-05.
- Reminder template positional order: patient_name, clinic_name, appointment_date, appointment_time, doctor_name (mapping.ts and the DB row).
- `appointment_reminders (tenant_id, visit_id) -> visits` is ON DELETE RESTRICT (P1-08, delete_rules.test.sql: no CASCADE of history; a tenant
  delete still cascades, composite_fks case 6); `queue_id -> communication_queue` ON DELETE SET NULL with a full index (fk_indexes.test.sql
  refuses a partial one).
- Registries touched beyond the BRIEF list: tests/authz/table-matrix.ts (+ `npm run authz:gen`: authz_matrix, completeness, access_lock_rls,
  AUTHZ-MATRIX.md), table-matrix.spec.ts DELETE list, composite_fks.test.sql (new tenant FK), sensitive-actions-db.spec.ts case,
  guard valid-inputs entry, ensure-schedules spec + restore_drill_checks.sql + runbooks (ten schedules).

MSG91 WhatsApp template draft (PO action 1; category UTILITY, language en, name `appointment_reminder`):
- Header (text): `Appointment Reminder`
- Body: `Hello {{1}}, this is a reminder of your appointment at {{2}} on {{3}} at {{4}} with {{5}}. Please confirm if you will be attending, or
  choose Reschedule or Cancel below.`
- Footer: `Reply STOP to opt out`
- Buttons (quick reply): `Confirm`, `Cancel`, `Reschedule`
- Sample values: {{1}} Rahul, {{2}} Pune Care Clinic, {{3}} 3 Dec 2026, {{4}} 10:30 am, {{5}} Dr. Aditi Rao
- Parameters: 1 patient first name, 2 clinic name, 3 local date, 4 local time, 5 doctor display name (already "Dr. ..."; no "Dr." in the copy).
  Kept in lib/messaging/templates/whatsapp-templates.json. Until approved and its id is given, MESSAGING_PROVIDER=sink everywhere.

Fails-without (High: duplicate reminder), local DB only: `alter table public.appointment_reminders drop constraint appointment_reminders_once`
-> `tests/jobs/reminder-scan-db.spec.ts -t concurrent`:
`× two concurrent producers make one reminder per window (unique visit, window, time) — expected [ '24|queued|-', '24|queued|-' ] to deeply
equal [ '24|queued|-' ]` (1 failed). Restored (`add constraint appointment_reminders_once unique (visit_id, window_h, scheduled_at)`), the
spec passes 3/3; a later `db reset` re-applied 000162 for the evidence runs. (First attempt with a conflict target made the race an error
instead of a duplicate; the producer now uses a target-less ON CONFLICT so the constraint is the only control.)

Runs (local stack clinicos12a, CLINICOS_LANE_PORT_OFFSET=1000, --retry=0 / --retries=0, after a final `db reset`):
- pgTAP lane: 92 files, 10546 tests PASS; `assert-pgtap-report.mjs` PASS (floor 10546, required 92). appointment_reminders 50/50.
- Vitest tests/jobs tests/messaging + grep hits (readiness, health, sensitive-actions, authz matrix/drift, dpdp, remove-member,
  notifications, ops ensure-schedules/heartbeat/report/quota/restore-drill, pwa sign-out, query cleanup, reschedule, security sweeps,
  guard-actions, webhook-lockdown, storage, lock-enforcement): 63 files, 1964 tests PASS (first pass: 4 failures, all registries —
  sensitive-actions case list, table-matrix DELETE list — fixed; guard-actions leg 3 needed the valid-inputs entry).
- e2e (`npm run e2e:build`, then tests/e2e/settings on desktop-chrome): 3 passed (reminder-settings x2, developer-test-ping) + 8 setup.
- typecheck clean; `npx eslint .` 0 errors; `npm run inventory` 0 flagged; ci:ui-policy and ci:ai-l1 PASS; schema snapshot --check PASS.

## Integration (12A-05 merge)

`v2/phase-12a-api-v1` (243a865f, 12A-05, migration 000163, built in parallel from 73e9d8e9) merged `--no-ff` onto 12A-03/04 (1cd227bc).
- Conflicts (9), resolved by keeping both sides: expected-migration.ts -> 000163; assert-pgtap-report.mjs (history rows of both,
  REQUIRED_FILES union: message_governance, consent_v2, appointment_reminders, api_v1); assert-vitest-report.mjs (REQUIRED_FILES union and
  both history rows; Vitest FLOOR left at 6455 for the 12A-close re-measure); command-latency.ts (reminder_scan_system and the three api_v1
  rows); definer_functions.test.sql (grantee list and lock-class rows of both); sensitive-actions-db.spec.ts (imports of both);
  schema-snapshot.txt, access_lock_rls / authz_completeness (taken from one side, then regenerated).
- Regenerated after `supabase db reset --local`: `npm run db:types` (no diff vs the auto-merge), schema snapshot `--write` then
  `--check` PASS, `npm run authz:gen` (table-matrix.ts already held appointment_reminders and tenant_api_settings: authz_matrix 6912
  cases, completeness and access_lock_rls lists carry both tables).
- pgTAP FLOOR: merge 10715 = 10546 (12A-04) + api_v1 73 + authz_matrix 96 (the tenant_api_settings rows), measured 93 files / 10715;
  then 10722 = 10715 + api_v1 7 (the integration cases below), measured 93 files / 10722, report gate PASS.

Interaction findings
- (a) API booking under 12A-03 governance: the API's booking runs `register_and_book`, whose staff step enqueues `appointment_booked`
  (staff-initiated, not consent-gated). The api_v1 case asserted only a row count; it now asserts `appointment_booked|pending` for a patient
  without reminder consent. No governance change.
- (b) Reminders across API writes: the API calls `reschedule_visit` / `cancel_visit`, so 12A-04's claim-time re-check applies unchanged.
  New api_v1 section 7b (7 cases): API booking for a consenting patient gets its 24 h reminder on the scan; API reschedule -> the old queue
  row is `cancelled` `governance:VISIT_CHANGED` at claim, the next scan queues the new time's reminder and it claims; API cancel ->
  VISIT_CHANGED at claim.
- (c) Function bodies: 000163 creates/replaces no function of 000161/000162 (object sets disjoint: 163 touches webhook_event_subject,
  webhook_delivery_claim, api_keys_scope_guard and its own api_* functions; 161/162 touch the messaging/consent/reminder ones). After the
  reset `pg_get_functiondef` shows message_claim_check with VISIT_CHANGED, REMINDERS_OFF and the governance call, communication_queue_claim
  calling it, step_enqueue_booking_message / step_create_patient with 12A-03's consent code, webhook_delivery_claim with
  previous_signing_secret and webhook_event_subject with row_version (163).
- (d) "ClinicQ Developer Settings" ping text: only in applied migrations (000036, 000041, 000108, 000163) plus the test that asserts the
  migrated text (tests/jobs/enqueue-webhook-rpc-db.spec.ts); no non-migration product code holds it, so nothing changed. Still branded
  outside migrations (12A-05's surface, not in this task's scope; for the PO): the /api/v1/docs page title "ClinicQ Developer REST API",
  the OpenAPI info.title "ClinicQ API v1 (voice bot)" (generator + spec + baseline), and the `X-ClinicQ-Signature` / `ClinicQ-Webhook/1.0`
  headers (wire contract, VERIFICATION_LOG line 829 ruling).
- ci:ai-l1 failed on the merged tree (and on the 12A-05 branch): two STALE exceptions for developer-settings key copy that 12A-05 rewrote
  without "AI". Removed from scripts/ci/ai-l1-allowlist.json.
- CI 46244391137 pixel-7 failure (tests/e2e/pwa/04-offline.spec.ts), hypothesis verified: on pixel-7 (839 px) the register sheet ends at the
  banner's top (785 px), but 12A-03's reminder-consent field makes its scrolling body 730 px in 634 px, so "Register patient" sat at 821-865 px,
  off screen (elementFromPoint null), not under the banner. Without the edit 1 failed / 9 passed; with `scrollIntoViewIfNeeded` 10 passed
  (0 retries). Test-only fix; no product change.

Decisions accepted (approved by the CTO delegate, 29 Nov)
- 12A-05 patient lookup is POST without an Idempotency-Key: it is a read, and POST keeps the phone number out of URLs and logs.
- Booking a new caller takes name, mobile and optional date of birth + sex only (no clinical fields).
- API reschedule/cancel notify through the staff command steps (the same messages and webhooks as the staff action).
- The generated OpenAPI spec and its baseline live under lib/api/openapi/.
- 12A-04: 20 s reminder.scan handler budget; 30-min lookback; `failed` status + REMINDERS_OFF reason; the quota notice on the reminder
  settings card only; the reminder settings write directly under RLS (no definer command).

Runs (stack clinicos12a, CLINICOS_LANE_PORT_OFFSET=1000, --retry=0 / --retries=0, after `db reset`)
- pgTAP lane: 93 files, 10722 tests PASS; `assert-pgtap-report.mjs` PASS (floor 10722, required 93). api_v1 80/80.
- Vitest tests/api tests/webhooks tests/messaging tests/jobs tests/security tests/authz tests/auth tests/settings tests/scheduling tests/visits
  tests/patients, in four batches: 158 files, 3612 tests, 0 failed. (A single combined run hit p1-34-lint-gates' 180 s timeout on the
  repo-wide counters under load; the case passes in its own batch.)
- e2e (`npm run e2e:build`; tests/e2e/settings, tests/e2e/pwa/04-offline, tests/e2e/security on desktop-chrome + pixel-7): 77 passed,
  3 skipped (desktop-chrome-only by design: reminder-settings, public-token-rate-limit), 0 failed.
- typecheck clean; `npx eslint .` 0 errors; `npm run inventory` 0 flagged; ci:ui-policy PASS; ci:ai-l1 PASS (after the allowlist fix);
  `gen-openapi.mjs --check` and `openapi-breaking.mjs` PASS; schema snapshot --check PASS.

## 12A-06a Review fixes (000164_review_fixes_12a)

Scope: the triaged list (CTO delegate). One migration, 000164. Every High/Medium has a test that fails without the fix (below).

Fixed (finding -> how -> test)
- H-1 pass-the-hash: the request still presents sha256(raw) hex; `api_keys.key_hash` stores sha256(that hex) (`storedApiKeyHash`,
  features/api-keys/service.ts); `private.api_principal` compares `encode(extensions.digest(p_key_hash,'sha256'),'hex')`. Column SELECT on
  `key_hash` revoked from authenticated (INSERT kept: the app writes the stored digest); every key stored before 000164 revoked (cannot be
  re-hashed). Tests: review_fixes_12a 1-7 (stored value -> INVALID_KEY, ex-admin with it refused, manager cannot SELECT key_hash),
  v1-voice-bot-db "H-1".
- M-1 kill switch: `public.platform_settings.api_v1_enabled` (default false, no tenant grant, set by SQL); api_principal answers
  `API_DISABLED` first (no lookup, no usage row); `withApi` maps it to the plain 404; `api_v1_status('API_DISABLED')` = 404. Test lanes turn
  it on: api_v1.test.sql and review_fixes_12a.test.sql (in their rollback), v1-voice-bot-db.spec.ts beforeAll (left on), command-latency.ts.
  ADR-011 amendment updated (docs/v2/ARCHITECTURE_DECISIONS.md).
- M-2 / L1 limiter ip key: `enforce()` sends HMAC-SHA256(RATE_LIMIT_KEY_SECRET, address) hex for ip policies (`ipRateLimitKey`, Web Crypto so
  the proxy can use it); `public.rate_limit_hit` accepts only `^[0-9a-f]{64}$` for ip policies. New env RATE_LIMIT_KEY_SECRET (lib/env.ts:
  required in staging/production, >= 32 chars, no `not-real` placeholder in a deploy tier, never another secret's value; .env.example
  regenerated). Test lanes: LOCAL_RATE_LIMIT_KEY_SECRET (`"not-real-rate-limit-key-".repeat(2)`, built at run time) pinned in
  tests/setup/test-env.ts (guard) and tests/e2e/support/app-env.ts; Vitest leaves it unset and the app's local fallback is the same value
  (limit.spec asserts the helper's HMAC equals `ipRateLimitKey`). Residual accepted: anon row bloat in rate_limit_buckets (1-day purge).
- M-3 key expiry: `api_keys_scope_guard` (member INSERT) forces `created_at := now()` and requires `expires_at` in (now(), now()+730 d]
  (API_KEY_EXPIRY_INVALID, 22023). Tests 12-14.
- M-4 quota: INSERT/UPDATE column grants on tenant_messaging_config without monthly_quota, messages_sent_this_month,
  quota_warning_threshold, quota_warning_sent_at (the reminder settings upsert writes none of them). Tests 15-17.
- M-5 template sources: `public.enqueue_message` fills patient_name / clinic_name / doctor_name from the patient, the clinic and the visit's
  doctor (`private.message_safe_name`), ignoring caller values; a `link` parameter and any button url must pass
  `private.member_share_link_ok`: `<https host | http loopback>[:port]/r/<64 hex>` naming a live, unrevoked share token of this clinic
  created by this caller for a document/prescription/invoice/referral of this patient. Tests 18-23 + enqueue-message-rpc-db.
- M-6: `message_claim_check` blocks an appointment_reminder TOO_LATE after scheduled_at - 30 min; TOO_LATE in block-reasons.ts. Tests 26-28.
- M-7 plain STOP: route falls back (no replyMsgId) to `public.record_patient_reply_opt_out_by_number(system actor, +91 sender)` (service
  role): every patient in any clinic whose phone or guardian phone is that number and who has a WhatsApp row with an external id sent to it
  is opted out with a withdrawn patient_reply consent (shared `private.patient_reply_opt_out_apply`; the queue-row RPC now uses it too).
  No reply, no number logged. Tests 38-42 + governance-db "M-7".
- Lows: L-1 tenant policies need staff:invite (invite.tenant) / consultations:edit (ai.tenant); L-2 is_deleted restricted; L-3 api_v1_book
  SLOT_UNAVAILABLE for a doctor without a stored schedule; L-4 claim lock_timeout 2s; L-5 ops.cleanup clears expired previous webhook secrets
  (new count key webhook_previous_secrets; ops-cleanup spec updated); L-6 no member INSERT on consent_records (no app code inserts; matrix
  rule now rpc_only; consent_v2 / actor_bindings_audit assert the refusal and keep the guard covered on a session path); L4 booking /
  reschedule / cancel steps sanitise names (never fail the command); L7 a member-inserted webhook secret must be `whsec_` + 48 hex (BEFORE
  trigger, not a CHECK: many system fixtures use other strings); L8 the signer tries every v1 value (malformed ones are skipped).
- Branding: /api/v1/docs title and OpenAPI info.title without "ClinicQ" (spec + baseline regenerated; openapi-breaking PASS). Headers kept.

Decisions (one line each)
- Kill switch lives in the existing single-row `public.platform_settings` (no tenant access already, holds the AI kill switch) rather than a
  new ops table.
- Link origin cannot be pinned in SQL (no app origin there): https to any host, or http to a loopback host; the token row binds the link to
  this clinic, this patient and this caller. Pinning the origin at send time is backlog (below).
- doctor_name without a visit is "Doctor" (no member-chosen text).
- ai.tenant needs consultations:edit (no AI permission exists; the AI features are clinician features).
- STOP by number requires an outbound WhatsApp row with a provider id to that number for that patient (proof the number was messaged).
- A Vitest spec leaves the platform switch on (parallel files); the off case is pgTAP (rollback) and one sequential route case.
- Reminder producer names are not sanitised (it skips, never fails the batch; low value).

Fails-without (stack clinicos12a; the 000164 function/grant reverted via psql, the file run, then restored; a final `db reset` re-applied 000164)
- H-1 (compare `k.key_hash = p_key_hash`): review_fixes_12a `# Failed test 3: "H-1: the stored key_hash presented as the key is refused
  (INVALID_KEY)" have: ok want: INVALID_KEY` (and test 2: the presented hash no longer authenticates).
- M-1 (flag check removed): `# Failed test 8: "M-1: with the platform switch off a valid key is refused API_DISABLED"`, test 9 (usage counted).
- M-2 + L-1 (000160 rate_limit_hit): rate_limits `# Failed test 9: "12A-06a M-2: an address in clear is refused" have: true:29`, test 10,
  test 21 (L-1 have: false:0); review_fixes_12a test 37 (L-1 AI have: true).
- M-3 (forced created_at/expiry removed): `# Failed test 12: "M-3: a forged future created_at cannot stretch a key past 730 days from now"
  have: ok`, tests 13-14.
- M-4 (`grant insert, update on tenant_messaging_config to authenticated`): `# Failed test 15: "M-4: the owner cannot raise the monthly
  quota"`, test 17.
- M-5 (000090 enqueue_message body): `# Failed test 18 ... have: Pay now at evil|Fake Clinic`, tests 19, 21-23 (arbitrary link, other member's
  token, other patient's token, button url all queued).
- M-6 (TOO_LATE check removed): `# Failed test 26 ... have: processing|processing:- want: none|cancelled:governance:TOO_LATE`, test 27.
- M-7 (route fallback disabled): governance-db `× 12A-06a M-7: a plain STOP ... → expected [ 'f' ] to deeply equal [ 't' ]`.
- L4 (unsanitised patient name in the booking step): review_fixes_12a aborts `ERROR: INPUT_INVALID` at the L4 case.

Backlog (no fix, owner)
- L3 limiter lock serialisation under a same-key burst -> V2-14 (perf; 12B/V2-14).
- L5 share token minted before a governance block (never sent, 7-day TTL) -> V2-13.
- L6 / L-7 quota counts only sent rows (queued rows and concurrent overshoot) -> V2-13c (plan quotas).
- api_key_usage_daily writable by clinic:manage (pre-12A) -> V2-13.
- Unused webhooks:manage-only key scope -> V2-14 cleanup.
- Pin the share-link origin at send time (message.send checks link params start with NEXT_PUBLIC_APP_URL/r/) -> V2-13.
- Rename X-ClinicQ-Signature / ClinicQ-Webhook/1.0 with a dual-header period -> V2-14.

PO actions (new)
- Set RATE_LIMIT_KEY_SECRET (openssl rand -hex 32, its own value) on staging and production before this deploys (boot refuses without it).
- Turn API v1 on per environment by SQL when wanted: `update public.platform_settings set api_v1_enabled = true where id;` (off after
  migrate; also needs API_V1_ENABLED=true and the clinic owner's switch). Existing API keys were revoked: re-issue.
- WhatsApp templates changed in 12A (brand footer removed by 12A-04; appointment_reminder new) need Meta re-approval through the PO-run
  msg91 template sync: appointment_booked, appointment_rescheduled, appointment_cancelled, prescription_ready, receipt_issued,
  lab_report_uploaded, referral_letter_issued, consultation_documents, appointment_reminder, follow_up_due, pediatric_vaccine_due,
  balance_due_reminder (the 12 entries of lib/messaging/templates/whatsapp-templates.json whose footer 12A-04 changed).

Registries: expected-migration 000164; schema snapshot --write/--check PASS; `npm run db:types`; `npm run authz:gen` (consent INSERT
rpc_only, webhook insert fixture whsec-shaped); definer_functions (record_patient_reply_opt_out_by_number service_role + access class neutral,
patient_reply_opt_out_apply internal); grants unchanged by row (column grants asserted in review_fixes_12a); pgTAP REQUIRED_FILES +
review_fixes_12a; FLOOR 10765 = 10722 + 43 (measured); `node scripts/ci/env-example.mjs` (.env.example + RATE_LIMIT_KEY_SECRET);
command-latency.ts (stored double hash, platform switch on, HMAC-shaped ip keys); ops-cleanup spec (webhook_previous_secrets); OpenAPI
spec + baseline regenerated (title only). No route or action added (guard manifest unchanged; inventory 0 flagged).

Runs (stack clinicos12a, CLINICOS_LANE_PORT_OFFSET=1000, --retry=0 / --retries=0, after `db reset`)
- pgTAP lane: 94 files, 10765 tests PASS; assert-pgtap-report PASS (floor 10765, required 94). review_fixes_12a 43/43.
- Vitest: tests/api tests/webhooks tests/messaging tests/jobs tests/rate-limit tests/config tests/setup (67 files, 1237 tests; first pass 45
  failed: env profiles without the new key (43) and two enqueue cases relying on member names/links; fixed and re-run green) and
  tests/security tests/settings tests/patients tests/authz tests/auth + ops-cleanup (82 files, 2538 tests; first pass 4 failed:
  table-matrix consent rule, three review3 cases sending an arbitrary link as a member; fixed and re-run green), plus lock-enforcement,
  readiness-probe: all green on re-run (362 + 42 tests).
- e2e (`npm run e2e:build`; tests/e2e/settings, tests/e2e/security, tests/e2e/pwa/04-offline on desktop-chrome + pixel-7): 77 passed,
  3 skipped (desktop-only by design), 0 failed (public-token-rate-limit exercises the HMAC ip key end to end).
- typecheck clean; eslint 0 errors; inventory 0 flagged; ci:ui-policy PASS; ci:ai-l1 PASS; gen-openapi --check + openapi-breaking PASS.

## Orchestrator decisions at the review round (CTO delegate)
- M-1 platform kill switch (`platform_settings.api_v1_enabled`, default off) accepted in addition to C-3's env flag + clinic
  switch: the anon RPCs are reachable through PostgREST, so the only global off switch that holds must live in the database.
- Footer change ("Reply STOP to opt out", brand removed) kept on every template, with the plain-STOP fallback built so the footer
  is true; Meta re-approval of the changed templates is a PO action (12A-P2).
- `inbound-retry-db` CI failure (46244391137) root-caused to a 1-in-100 synthetic number collision, fixed in f3784e77; the
  pixel-7 offline failure root-caused to the consent field pushing the sheet's submit below the fold (649d149b).
- Vitest FLOOR stays 6455 (a floor; CI measures ~8990): re-measure is a V2-14 hygiene item.

## Close
- PR #26 merged 2ba38e95 on CI 46272950777 (head 9e1d0b50, attempt 1, all jobs green, 0 retried). Close PR: evidence-12A
  (local run + `--ci-run`), 12A-VERIFICATION.md, placeholders filled, and `review_fixes_12a` test 39 made data-independent
  (a local pgTAP pass after Vitest found 3 patients messaged at the shared synthetic number; the test now asserts "at least our
  two" and test 40 checks our patients by id).
- Stacks: the 12A-05 lane's third stack (clinicos12a5) was stopped by its executor; this lane's stack (clinicos12a) is stopped
  at the close.
- Close CI run 46281210350 (PR #29) failed api_v1.test.sql 67-71: the claim re-checks governance at the wall clock, and the run
  started at 21:30 IST, inside the default quiet hours, so the claims deferred. Root cause = time-of-day dependence in the
  12A-04/05 pgTAP claim helpers (appointment_reminders.test.sql had the same latent defect, reproduced locally at 21:34 IST:
  8 failures). Fixed in the tests (quiet hours lifted for the claim only; producer quiet-hours rules stay pinned with fixed
  times); the full pgTAP lane passes at 21:3x and 02:44 IST (94 files, 10765). Not retried. The 12B lane landed the same
  forward-fix first (36c33cf7, quiet hours start = end during the claim); merging feature/v2 into the close branch kept its version.
