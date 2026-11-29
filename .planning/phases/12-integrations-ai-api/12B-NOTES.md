# V2-12B execution notes

Executor: Claude (CTO delegate, PO deadline 6 Dec 2026). Branch `v2/phase-12b-ai-scribe` off 5e9e7ee7 (12A-01) + `v2/phase-12-plans` (already in it)
+ `origin/v2/phase-12a-api-messaging` (merged twice: the 12A-02 rate limiter `ai.user`/`ai.tenant` is a precondition, and 12A's lane-port offset).
Planner rec C-1 accepted (12B closes on L1/L2 + the L3 harness proven on the stub; the live L3 report is a G5 precondition, PO action 12B-P3).

## Local stack

Own stack `clinicos12b` (ports +3000: api 57321, db 57322, shadow 57320, studio 57323, inbucket 57324, analytics 57327, pooler 57329; e2e 6100,
fakes 6101/6102, Vertex stub 6103). Only `supabase/config.toml` is patched locally (skip-worktree); the test constants use 12A's
`CLINICOS_LANE_PORT_OFFSET=3000` (no local patch). Every command runs with
`CLINICOS_LANE_PORT_OFFSET=3000 NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:57321 SUPABASE_URL=http://127.0.0.1:57321 MAILPIT_API_URL=http://127.0.0.1:57324`.

## Decisions (one line each)

- E-1 Merged 12A's branch early (not only at its merge): the gateway's rate limits are 12A-02's `ai.user`/`ai.tenant` policies (000160).
- E-2 AI SDK `ai` 7.0.184 and `@ai-sdk/google-vertex` 5.0.149 (latest stable at install, exact pins); `@ai-sdk/{google,openai,react}` and the zod
  overrides removed; `npm audit --omit=dev` 0 vulnerabilities, so 12A-01's audit allowlist row (jsondiffpatch via ai@4) has nothing to waive.
- E-3 `generateObject` is deprecated in AI SDK 7: the adapter uses `generateText` + `Output.object` (the same provider-native response schema:
  `responseMimeType: application/json` + `responseJsonSchema`, asserted in the L2 capture).
- E-4 Host assertion lives in the adapter's fetch: any URL other than `https://asia-south1-aiplatform.googleapis.com/v1beta1/projects/<p>/locations/asia-south1/...`
  (or the loopback stub in a test tier) is refused before a socket opens. `GOOGLE_VERTEX_API_KEY` (express mode = global endpoint) is a refused
  env name in every tier.
- E-5 D-5 test seams: `fake.ts` (ESLint: tests only) and the adapter's DI `{fetch, bearer}`; the only env switch is `AI_VERTEX_BASE_URL`, which the
  schema allows as a loopback URL in development/test/e2e/ci only and refuses in staging/production. With it no service-account exchange runs.
- E-6 `AI_PROVIDER=mock` stays an accepted value (the Vitest lane's offline marker, pinned by the test guard and `.env.test`, which we never read);
  refused in staging/production and never a provider. The e2e server runs `AI_PROVIDER=vertex` + the loopback stub (test guard option `vertexStub`).
- E-7 D-7: `ai_reserve` already took the visit (000091). 000165 stores it on the reservation; `ai_record_call` refuses another visit or feature
  (AI_RESERVATION_VISIT_MISMATCH) and takes the row's visit from the reservation. `ai_commit` is unchanged (nothing to tie: it only meters).
- E-8 One call ends a reservation: `ai_record_call(...)` commits (ok, expiry at clock_timestamp) or releases (any failure) and writes the metadata
  row in the same transaction. On AI_RESERVATION_EXPIRED the gateway records the call again as `expired` (which releases) and discards the draft.
- E-9 The step-9 re-check accepts `ok` and `over_quota` (the call's own live reservation counts towards the quota).
- E-10 No separate `ai_mark_accepted` RPC: acceptance is set inside `save_consultation_draft` (000166) in the save's transaction; a public definer
  write path nobody needs would only be attack surface.
- E-11 D-11 as one SQL function `ops.ai_housekeeping()` on pg_cron every 10 minutes (reservation cleanup + the 90-day rollup into
  `ops.ai_usage_platform_monthly`), added to `ops.ensure_schedules()` (ten schedules). Not app job kinds: no external I/O, idempotent in one
  statement; nothing for the runner to do.
- E-12 `/api/ready` AI state needs the platform flag: `readiness_probe` (000043 body) gains `ai_scribe_on` (still one anon call, no provider call).
- E-13 `save_consultation_draft` gains `p_ai_provenance`: the 000116 body moves unchanged by `ALTER FUNCTION ... RENAME/SET SCHEMA` to
  `private.save_consultation_draft_core` (no copy of 400 lines, no API grant) and the new public function calls it first, then applies the
  provenance. The provenance UPDATE also bumps `draft_version` (the row's version trigger): the answer returns the version after it.
- E-14 Provenance is stored as `{"<ai_call_id>": {section: as_is|edited}}` (accepts of one call merge) with `accepted` none/partial/all/edited
  (edited if any accepted section was edited; `all` only with "Accept all" as-is).
- E-15 Accepted examination text goes into the notes as `O/E: ...` (as the shorthand bar keeps o/e); `diagnosis_as_written` is shown, not applied
  (the doctor adds it through the coded diagnosis typeahead).
- E-16 The entry point is decided by `consult_screen` (000166 CREATE OR REPLACE of the 000124 body with one `ai_scribe {available, opted_in,
  objected}` part, from the same `my_entitlements` read; `private.ai_feature_on` is a boolean definer read of the switch) plus the deploy switch:
  the consult page's call count is unchanged. Killed = no entry point (an open panel shows the killed message on its next draft).
- E-17 No "AI (Preview)" item in the global navigation: an entitlement-dependent nav needs an entitlement read in the dashboard layout on every page
  (09E R-13 keeps entitlements out of the session bootstrap; latency budgets). The owner reaches `/settings/ai` from the scribe panel, which exists
  only while entitled; the page itself says "not available" without the entitlement.
- E-18 "After the trial" (PO-25) is driven in e2e by re-seeding clinic A's subscription `active` on Standard (no TEST_NOW clock exists).
- E-19 `requireRecentAuth` (V2-11) is not on feature/v2 yet: the opt-in action is a sensitive action (fresh liveness and role); the recent-auth
  step is a forward-fix once V2-11 merges (FF-1).
- E-20 The objection switch is a small action `setPatientAiObjection` (patients:edit, RLS update of the flag; the 000092/000094 triggers stamp,
  audit and restrict clearing). Shown in the consult for a role with patients:edit while AI is offered (or the patient objected).
- E-21 The scribe is not in `D14_RATE_LIMITED_ACTIONS`: its limit is inside the gateway after the cheap refusals (a killed deploy never reaches
  the limiter), proven in `tests/ai/gateway-l2.spec.ts`.
- E-22 `ai_gateway_gates.test.sql` folded into `ai_calls.test.sql` (reservation tied to the visit); the two-parallel-reserves proof is the existing
  `tests/ai/ai-reserve-concurrency.spec.ts` (two PostgREST sessions; pgTAP cannot run two transactions).
- E-23 The e2e Vertex stub is a plain loopback `node:http` server (global setup), not MSW: MSW intercepts in-process and the Next server is
  another process. MSW is used for the in-process L2 capture.
- E-24 Pseudonymisation over-masks on purpose (a 6-digit lab value reads as a PIN, a transliteration can catch a common word); placeholders are
  restored for display, so the doctor sees the original. v/w equivalence dropped ("warm" matched "Verma").
- E-25 The L3 scorer measures examination fabrication and invented drugs on the model's raw output (before the post-checks drop them): the product
  is safe either way, but the release rule judges the model.
- E-26 `ai-eval` added to the workflow policy's known Environments (PO action 12B-P3 creates it, PO as reviewer); the job follows the
  Environment-job rules (feature/v2 only, exact-ref step, no cache, `--ignore-scripts`, no persisted credentials).

## Forward-fix items

- FF-1 Add `requireRecentAuth` to `setAiOptIn` when V2-11 merges (owner with MFA enrolled).
- FF-2 V2-13 retention rules: `ai_calls` 90 d (already rolled up by `ops.ai_housekeeping`), `ai_usage_monthly` 13 months, deletion at archive.
- FF-3 V2-13c admin portal view over `ops.ai_weekly`.

## Fails-without evidence (local stack clinicos12b, --retry=0 / --retries=0; each mutant restored, the restore re-run green)

- **High, PHI to provider (12B-01).** The known-identifier loop of `pseudonymise` emptied → `tests/ai/gateway-l2.spec.ts` "is pseudonymised…":
  `× "Ramesh" reached the provider: expected '{"generationconfig":…' not to contain 'ramesh'`. Restored: 1 passed.
- **High, gate skipped (12B-01).** The objection check removed from `context.ts`. Alone it is still refused (defence in depth: `ai_preflight` and
  `ai_reserve` check the objection too). With the `private.ai_gate` objection branch also neutralised on the local DB (psql `CREATE OR REPLACE`
  of its own definition with `IF false`), the objected case reaches the provider: `× the patient objected → expected { ok: true, draft: … } to
  deeply equal { ok: false, code: 'patient_objected' }`. Both restored (the function from its saved definition), the case green again.
- **High, write without a click (12B-03).** `scribe-panel.tsx` calling `onAccept` on draft arrival (mutant e2e build) → `tests/e2e/consult/scribe.spec.ts`
  @golden on desktop-chrome: `expect(before.chief_complaints).toEqual([])` received the two drafted complaints ("Fever 3d", "Cough 2d"). Restored,
  rebuilt: the spec passes on desktop-chrome, pixel-7 and iphone-15 (27 tests with setup).
- **Scorer (12B-04).** `tests/ai/eval-l3-stub.spec.ts`: five corruptions (schema, invented examination, invented drug, PII echo, missed complaints)
  each fail the scorer; the recorded stub outputs pass.

## Runs

- Affected Vitest (tests/ai, security, consultation, config, api, setup, ci, ops, auth, patients, audit, entitlements, authz): 4788 passed, 9 failed
  first run; fixed: the two 05b AI specs now switch the (000166-killed) flag on for their file, the guard world exempts the scribe's positive control
  (AI off in the lane; LEG3_CONTROL_EXEMPT with the reason), the opt-in action's guard is membership-only, the restore drill expects ten schedules,
  the AI-02 labelled files keep their literals (equality asserted). Rerun of those files: green. Remaining local-only failures, as for 12A:
  `diagnostics-script`, `hosted-dump-diff`, `backup-roundtrip-db`, `restore-guards` (default container name/port, `age`); CI is the judge.
- pgTAP: `ai_calls` 26/26, `scribe_provenance` 22/22, `consult_draft_save` green.
- e2e (desktop-chrome, pixel-7, iphone-15): scribe.spec 27 passed; scribe-drills 3 passed (desktop-chrome).

## 12B-05a review fix round (one round; migration 000169_review_fixes_12b)

Reviews: isolated (Sonnet), no High, 4 Medium + 6 Low; adversarial (Opus), 1 High, 3 Medium, 4 Low. Dispositions:
- Adv H-1 (digit/known-number bypass by separators, zero-width and other-script digits) — FIXED: `canonicalText` (NFKC, `\p{Cf}` removed, every
  `\p{Nd}` digit to ASCII) is matched and sent; known numbers and the 10+ digit block accept up to 3 non-alphanumerics between digits. Corpus
  "hardened" cases (slash, comma, two spaces, brackets, en dash, ZWSP, Devanagari and full-width digits, Aadhaar with / and _).
- Adv M-1 (Rameshji) — FIXED: honorific suffixes (ji, bhai, ben, saab, ...) after a known name. Rev 4 (short and Devanagari names) — FIXED:
  2-letter patient/guardian names matched exactly; tokens split on `[^\p{L}\p{M}]`; a non-Latin known name matched as written.
- Adv M-2 (address; Devanagari spelling of a Latin-stored name; free-text conditions) — PARTLY: the patient's street line and PIN are known
  identifiers now. A Latin-stored name typed in Devanagari is not matched (no transliteration engine) and free-text chronic conditions stay in the
  context line (pseudonymised with the body): residual, measured by the L3 PII cases (AI §4.2 "Assumption (validate)"); FF-4.
- Rev 1 (grounding against the context line) — FIXED: post-checks run on the notes part only (`notesOfBlock`); L2 case with a span from the context.
- Adv M-3 / Rev 2 / Rev 3 (AI text saved without provenance; stale provenance after "Keep theirs"; message) — FIXED: a definite refusal
  (AI_PROVENANCE_INVALID, a sealed record) takes the accepted text back off the screen and out of the draft; offline/unknown/conflict keep it with
  its provenance and say so; "Keep theirs" clears the provenance; an accept that changes nothing attaches none.
- Rev 5 (sections without their field) — FIXED in 000169 (INPUT_INVALID). Rev 6 (`all`) — FIXED: three sections as-is = all.
- Adv L-1 (caller-chosen cost/tokens) — FIXED in 000169: cost computed in SQL (`private.ai_cost_paise`), tokens/latency/drops capped. A direct
  `ai_reserve` + `ai_record_call` `ok` row without a provider call remains possible for the caller's own clinic and own text (own quota; threat
  register residual). `p_timeout_s` stays caller-chosen within 10-300 s (own-clinic quota only).
- Adv L-2 (adapter importable) — FIXED: ESLint `aiAdapter` group; the action gets the provider from `gateway.deployProvider()`.
- Adv L-4 (delimiter strip) — FIXED. Adv L-3 (`ai_scribe_on` on the public probe) — ACCEPTED (a platform boolean, by design).
- Rev 7 (no nav entry; owner cannot opt in while killed) — ACCEPTED (E-17): opt-in becomes relevant only after the PO's switch-on.
- Rev 8/9 — FIXED: `tests/ai/vertex-contract.spec.ts` (URL, bearer, no API key, native schema, malformed body, 503, abort, audio).
- Rev 10 — noted for V2-13 (deletion at archive).
- Registry fallout of the full pgTAP lane: visit references of ai_calls/ai_quota_reservations are plain RESTRICT FKs (P1-08 delete rules; the
  composite-FK register is unchanged); `ai_calls` joins the authz matrix (SELECT owner or admin of the active, full clinic: `billing` + `full`,
  the matrix has no owner-only rule; E-27), access-lock sweep 44 tables, consult_screen key lists gain `ai_scribe`. pgTAP lane 93 files / 10544.

- FF-4 Devanagari transliteration of Latin-stored names and coded chronic conditions for the context line (V2-14 or the AI release after L3).

## CI forward-fixes (PR #28)

- CI 46262724542: L1-R5 (AI copy in consult-workspace.tsx moved to terms.ts), the route registries, `/settings/ai` in NOT_IN_NAV, the hosted-dump
  drift of two varchar `IN (...)` CHECKs on ai_calls (rewritten as anchored patterns in 000169), the register sheet's taller objection notice
  (shortened; with 12A's reminder checkbox the pixel-7 sheet foot went under the offline banner).
- CI 46272824095: ui-policy `mono-font` in the scribe panel (source span now semibold).
- CI 46281846299 (12A code, now on feature/v2; forward-fixed here as small test defects): the `appointment_reminders` / `api_v1` send-time pgTAP
  cases failed between 21:00 and 08:00 IST (the claim ran at the wall clock inside the default quiet hours) — the claim helpers switch the
  clinic's quiet hours off for the claim only; `developer-secrets.spec.ts` ran axe during the dialog's width-change transition on pixel-7 —
  it now waits for `settleAnimations`. Both root-caused and reproduced locally first.
- 000165 `ops.ensure_schedules` keeps 12A's `reminder-scan` (eleven schedules); 000165 was edited before it was applied anywhere shared (this
  branch only), not after.
- CI 46289117309 (pre-existing V2-09d/09e tests, time-of-day defects): `sensitive-actions-db` / `session-context-db` booked their check-in
  visit at now + 1 h, which is the next clinic day from 22:30 IST, so check-in answered VISIT_NOT_TODAY — the visit is now booked at now.
  `stale-write.spec.ts` (iphone-15 ran it at ~23:55 IST): past the clinic's midnight the re-read drops the row and its dialog with it, so the
  test no longer clicks "Keep appointment" in that branch; it asserts the row and the dialog are gone. Not retry-only: all three attempts failed.
