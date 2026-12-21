# V2-12A Integrations and API: summary

**Outcome:** patient messages are governed by one rule in the database, appointment reminders exist, every limited surface shares a Postgres counter, and a third-party voice bot can book, reschedule and cancel appointments without ever reaching clinical data.
- One SQL rule decides every patient message at enqueue and again at send: opt-out, purpose consent, quiet hours, monthly quota, clinic access level and restriction. A blocked message never reaches a provider.
- A reminder goes only to a patient with a granted `appointment_communications` opt-in, only while the visit is still booked at the same time, once per window.
- Search, public token pages, invitations and session-status are rate-limited by counters that two app instances share (429 with Retry-After).
- API v1 is the voice-bot surface only, with no service-role client; the OpenAPI spec is generated from zod 4 contracts and guarded by a breaking-change check.
- A webhook signing secret is shown once, then masked.

Branch `v2/phase-12a-api-messaging` (the plan said `v2/phase-12a-integrations-api`), PR #26 into `feature/v2`. Migrations 000160 to 000164.

CI run: https://github.com/thecliniqai/cliniqai-app/actions/runs/46272950777 (head 9e1d0b50, attempt 1, all jobs success, 0 retried)
Merge SHA: 2ba38e95 (PR #26, `gh pr merge --merge`)

Evidence, CI run and counts: see `12A-VERIFICATION.md` (tool output only). Test numbers below are quoted from `12A-NOTES.md` ("per NOTES"), not re-measured here.

## What shipped

| Plan | Migration | Changes |
|---|---|---|
| 12A-01 | none | zod 3.25.76 to exact 4.6.7 (`.uuid(` to `.guid(` at 139 sites, `z.record`, error maps, `error.issues`, env error map); Dependabot (`.github/dependabot.yml`); audit gate PASS with one allow-listed high (jsondiffpatch via `ai@4`, owner 12B-01, expires 2026-12-06) |
| 12A-02 | 000160 | `public.rate_limit_hit(policy, key)` with a closed policy list, fixed windows, 1-day purge; idempotency keys (24 h); wired to search, public token routes (in `proxy.ts`), invitations, session-status, palette; in-memory limiter kept until 12A-05 removed its last users |
| 12A-03 | 000161 | `private.message_governance`, `consent_state`, `record_consent`, `consent_snapshot`; consent v2 purposes with notice version, language, channel and evidence; registration, booking-sheet and patient-record reminder opt-in; STOP reply withdrawal; template parameter rules; fixed staff copy per block reason; `lib/messaging/governance.ts` deleted |
| 12A-04 | 000162 | `appointment_reminders`, `reminder_scan_system` and the `reminder-scan` schedule (every 5 min, ten schedules now), claim-time re-check (VISIT_CHANGED, REMINDERS_OFF), reminder settings card with the quota notice, `appointment_reminder` template row; brand footer replaced by "Reply STOP to opt out" on every WhatsApp template |
| 12A-05 | 000163 | Voice-bot API v1: `GET /slots`, `GET|POST /appointments`, `PATCH /appointments/{id}`, `POST /patients/lookup`; one anon-granted definer RPC per endpoint (`private.api_principal`); audit rows as `api_key` actor; idempotency in SQL; scopes; generated OpenAPI plus frozen baseline under `lib/api/openapi/`; clinic switch (`tenant_api_settings`); webhook secret column grants, `whsec_...last4`, rotate with a 24 h dual signature; clinical routes, patient export and DELETE removed; ADR-0005 register empty |
| 12A-06a | 000164 | Review fixes (see below) |

### 12A-06a review fixes (000164)

- **H-1 pass-the-hash:** the stored `api_keys.key_hash` is now a second SHA-256 of the presented hash; `key_hash` is not selectable by members; every key stored before this migration was revoked.
- **M-1:** platform kill switch `platform_settings.api_v1_enabled` (default false); the RPC answers `API_DISABLED` first and `withApi` returns a plain 404.
- **M-2 / L-1:** limiter ip keys are HMAC-SHA256 with the new env `RATE_LIMIT_KEY_SECRET`; tenant policies need `staff:invite` (invites) or `consultations:edit` (AI).
- **M-3:** a new key's expiry must be within 730 days of now; `created_at` is forced.
- **M-4:** quota columns of `tenant_messaging_config` are not member-writable.
- **M-5:** `enqueue_message` fills name parameters from the patient, clinic and visit doctor; a `link` parameter must be a live share token of this clinic, patient and caller.
- **M-6:** a reminder claimed less than 30 minutes before the visit is blocked (`TOO_LATE`).
- **M-7:** a plain STOP (no reply id) opts out by sender number, requiring an earlier outbound WhatsApp row to that number.
- Lows: L-2 to L-6, L4, L7, L8, and the "ClinicQ" strings removed from the API docs title and OpenAPI title.

Each High and Medium has a fails-without run recorded in `12A-NOTES.md`.

## Decisions D-1 to D-16 and C-1 to C-3

| ID | Outcome |
|---|---|
| D-1 | Split into 12A and 12B; the AI SDK major moved to 12B-01 |
| D-2 | zod 4 first (12A-01), so new contracts were born on zod 4 |
| D-3 | One governance rule in SQL; the TypeScript twin deleted |
| D-4 | Consent v2 data model in 12A-03; rights UI stays in V2-13 |
| D-5 | Reminder opt-in `appointment_communications`, staff-attested, default unticked |
| D-6 | Quiet hours for automated messages only |
| D-7 | Windows `{24, 2}` h by default, configurable (1 to 48 h, at most two) |
| D-8 | Quota stops automated reminders only; the owner notice is on the reminder settings card, not a shell-wide banner (latency) |
| D-9 | API v1 narrowed to the voice-bot surface |
| D-10 | No service role; per-endpoint definer RPCs (ADR-011 amended) |
| D-11 | Five scopes, immutable after create; expiry forced within 730 days (M-3) |
| D-12 | Lookup returns id, first name plus last initial, year of birth |
| D-13 | Idempotency-Key on writes, 24 h, mismatch 422; lookup is a POST read without a key |
| D-14 | Policy list implemented (000160); API v1 limits live inside its RPCs |
| D-15 | SES bounce webhook moved to V2-13b |
| D-16 | Webhook secret shown once, masked, rotate with a 24 h overlap |
| C-1 | **PO ruling 13 Nov: Resend through UAT, SES after go-live.** Overrides the planner's recommendation (SES in production now). No code change; the SES adapter stays in V2-13b |
| C-2 | Accepted: clinical `/api/v1` removed; backward compatibility enforced from the 12A baseline |
| C-3 | Accepted: `API_V1_ENABLED` allowed in every tier (default false) plus the clinic owner's switch; M-1 added a platform kill switch on top |

Decisions accepted by the CTO delegate on 29 Nov (from NOTES): lookup as a POST without an Idempotency-Key; new-caller booking takes name, mobile and optional date of birth and sex only; API reschedule and cancel notify through the staff command steps; the OpenAPI spec and baseline live under `lib/api/openapi/`; reminder handler budget 20 s, 30-minute lookback, `failed` status and REMINDERS_OFF reason, quota notice on the settings card only, reminder settings written directly under RLS.

## Deviations (from NOTES)

- Plan said the generated spec is `app/api/v1/openapi.json`; it lives at `lib/api/openapi/openapi.json` (baseline `openapi.baseline.json`) because that route directory serves it.
- `record_consent` takes `p_tenant_id` first and `p_client_request_id`; the plan's signature omitted both.
- Idempotency request hash is computed in SQL (the plan's `p_request_hash` parameter dropped); `rate_limit_hit` takes a policy name, not `(bucket, key, window_s, limit)`, so a caller cannot choose its own limit.
- Error codes: the plan's seven plus NOT_FOUND, SLOT_UNAVAILABLE, INVALID_STATE, VALIDATION_FAILED, INTERNAL.
- `npm install zod@4` hung on the AI SDK v4 peer range; resolved with `overrides` pinning zod for `ai` and the `@ai-sdk/*` packages (removed in 12B-01).
- Plan's 12A-03 left the owner quota banner to the reminders UI; it is on the reminder settings card only.
- Kill switch (M-1) and the clinic switch are an addition to C-3's recommendation.
- Process: 12A-05 was built in a parallel lane on its own branch and local stack and merged onto 12A-03/04 (conflicts in nine files resolved by keeping both sides); a second parallel Supabase stack served the lane (below).

## Backlog and forward-fix (owners)

| Item | Owner |
|---|---|
| L3 limiter lock serialisation under a same-key burst | V2-14 (perf) |
| L5 share token minted before a governance block (never sent, 7-day TTL) | V2-13 |
| L6 / L-7 quota counts only sent rows (queued rows and concurrent overshoot) | V2-13c (plan quotas) |
| `api_key_usage_daily` writable by `clinic:manage` (pre-12A) | V2-13 |
| Unused `webhooks:manage`-only key scope | V2-14 cleanup |
| Pin the share-link origin at send time (check link params start with `NEXT_PUBLIC_APP_URL/r/`) | V2-13 |
| Rename `X-ClinicQ-Signature` and `ClinicQ-Webhook/1.0` with a dual-header period | V2-14 |
| Consent rights UI (withdrawal history, guardian capture); direct INSERT on `consent_records` was closed for members in 000164 L-6 | V2-13 |
| Anon row bloat in `rate_limit_buckets` (1-day purge; accepted residual) | none (accepted) |
| `scripts/perf/command-latency.ts` row `refund_payment` fails locally with INPUT_INVALID (not touched by 12A) | none assigned (PO/orchestrator to place) |
| Vitest `FLOOR` left at 6455 (the 12A close re-measure is not done in 12A; pgTAP FLOOR is 10765, measured) | Orchestrator at the close, from the CI run |

Second local stack: 12A ran its own Supabase stack (`project_id clinicos12a`, ports +1000, e2e 4100) beside V2-11 on the default stack. The hard-coded test constants now read `CLINICOS_LANE_PORT_OFFSET` (a multiple of 100, 0..9000; unset keeps the defaults), a forward-fix made in 12A so any parallel lane edits only its own `supabase/config.toml`. Some suites that depend on the default container name, port or the `age` binary cannot run on such a lane (per NOTES: `readiness-probe-db`, `diagnostics-script`, `hosted-dump-diff`, `backup-roundtrip-db`, `restore-guards`, `e2e-app-env`, some GoTrue mail specs); CI on the default ports is the authority.

## Test numbers (per NOTES, local lane, not CI)

- pgTAP, after the last `db reset` (12A-06a): 94 files, 10765 tests PASS, gate PASS (floor 10765).
- Vitest, 12A-06a affected batches: 67 files / 1237 tests and 82 files / 2538 tests, plus 362 + 42 tests, all green on re-run; the full suite was last run once at 12A-01 (8853 passed, 12 failed, all lane-environment, none zod-related).
- e2e, 12A-06a: 77 passed, 3 skipped (desktop-only by design), 0 failed.
- typecheck clean, eslint 0 errors, `npm run inventory` 0 flagged, ci:ui-policy and ci:ai-l1 PASS, `gen-openapi.mjs --check` and `openapi-breaking.mjs` PASS.

CI numbers and the two-run evidence are in `12A-VERIFICATION.md`.

## Doc amendments

Applied in 12A-05: ADR-011 (`docs/v2/ARCHITECTURE_DECISIONS.md`), TARGET §3.5, ADR-0005 register state. Applied at the close: roadmap P1-19 and P1-37 rows, V2-12 status, DATA_HANDLING §6 (purposes implemented), VERIFICATION_LOG V2-12A entry, PO-ACTIONS section 8.

## PO actions

See `.planning/PO-ACTIONS.md` section 8 (12A-P1 to 12A-P7): MSG91 `appointment_reminder` template, Meta re-approval of the 12 changed templates, webhook header, `RATE_LIMIT_KEY_SECRET` before deploy, API v1 enablement and key re-issue, voice-bot DPA and residency, the deferred header rename.

## Hand-offs

- **12B:** policies `ai.user` 10/min and `ai.tenant` 60/min exist (tenant policy needs `consultations:edit`); fail mode is closed. zod 4 contracts are in place. The AI SDK allowlist row (jsondiffpatch, expires 2026-12-06) and the zod `overrides` go when 12B-01 replaces the AI SDK. 12B takes migrations 000165 to 000169.
- **V2-13:** `private.patient_is_restricted` body (treats erased as restricted); consent withdrawal-history UI, guardian consent and rights requests; retention for `appointment_reminders`, `communication_queue`, `rate_limit_buckets`, `idempotency_keys`, `api_key_usage_daily`; erasure now lives only in the staff workflow (API DELETE removed); backlog items above.
- **V2-13b:** SES adapter and the email bounce/complaint webhook (D-15; C-1 keeps Resend through UAT, SES after go-live); WhatsApp billing notices reuse `message_governance` (purpose `billing_notices`).
- **V2-13c:** plan quotas and the quota counting gap (L6/L-7).
- **V2-14:** webhook header rename, limiter lock and perf items, `webhooks:manage`-only scope cleanup.
- **V2-11:** if its patient page lands after 12A-03 it must keep `ReminderConsentControl`; the registration payload field is `appointment_reminders_consent`.
