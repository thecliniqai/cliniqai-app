# V2-11 Profile, registers, staff and settings, public pages: execution notes

Executor: Claude (Opus), CTO authority delegated by the PO (hard target 6 Dec 2026). Counts and results below are copied
from tool output; evidence lives in `evidence/` and the CI run.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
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

## Forward-fix items

- 11-00 FF-1 (low): `live_dropped` RUM count semantics, see "## 11-00", Forward-fix items.
- 11-01 FF-2 (medium): `visits_page` p95 over 80 ms on a 47-day range of 50,000 visits; FF-3, FF-4 (low): see "## 11-01".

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
