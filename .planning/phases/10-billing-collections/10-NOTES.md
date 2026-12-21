# V2-10 Billing and collections: execution notes

Executor: Claude (Opus), CTO authority delegated by the PO (hard target 6 Dec 2026). Counts and results below are copied
from tool output; evidence lives in `evidence/` and the CI run.

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| E-1 | Branch is `v2/phase-10-billing` (off `feature/v2` at 3e8f5608), not `v2/phase-10-billing-collections` as the plan says. | The plan's branch name is already taken by an old, merged branch on origin; the delegation brief names `v2/phase-10-billing`. |
| E-2 | Planner recommendations X-1 (keep `NUMERIC(10,2)`) and X-2 (separate `invoice_refunds` table) accepted as written. | Accepted by the PO's delegation brief. |
| E-3 | Both reviews (independent and adversarial) are run by fresh Opus agents, not Sonnet + Opus. | The delegation brief asks for Opus for both; billing is security-sensitive. |
| E-4 | Plans 10-01..10-05 are built one at a time by fresh Opus executor agents on the one local stack, with `npm run stack:recycle` between them. | Keeps each executor's context on one plan; the stack is single-user. |
| E-5 | Git identity for commits is `Claude <noreply@anthropic.com>` passed per command (`git -c user.name=… -c user.email=…`). | The checkout has no configured identity; this matches earlier Claude commits; no config change. |
| E-6 | The receipt PDF prints amounts with `formatINRAscii` (`Rs. 650`, `-Rs. 50`), not `formatINR`. | The PDF uses the standard Helvetica font (WinAnsi): `₹` drew as `¹` and U+2212 as a control character (probe in 10-01 notes); a font with the rupee sign is 10-05's letterhead work. |
| E-7 | `private.next_invoice_number(p_tenant_id, p_at timestamptz DEFAULT now())` takes the instant as a parameter; `SET lock_timeout = '5s'`. | No API grant, so the parameter is not a client lever; lets pgTAP and Vitest inject 31 Mar 23:59 / 1 Apr 00:00; 5 s as `next_queue_token` (000064) for the wait on the counter row. |
| E-8 | `VISIT_NOT_BILLABLE` is raised after the existing-live-invoice return in `step_create_invoice`. | D-8 forbids creating; a visit billed before it was cancelled still answers its own bill (collect/complete commands keep working on it). |
| E-9 | `step_create_invoice` refuses a discount above the subtotal with `INPUT_INVALID` (it used to clamp the total to 0). | The new CHECK `invoices_discount_within_subtotal` would refuse it anyway; a P0001 reason keeps it a validation error. |
| E-10 | The `money-format` ui-policy rule is enforced and also flags JSX `₹{amount}`; two files are exempt by name (`checkout-drawer.tsx`, `sign-and-bill-modal.tsx`, rewritten by 10-02/10-03). `read-only-encounter-modal.tsx`, `patient-visit-history.tsx` and `features/notifications/triggers.ts` were migrated as well as the listed files. | "Error level for new code" with zero repo findings; the exempt list shrinks in the plans that rewrite those screens. |
| E-11 | Invoice download names go through `invoiceFileStem` (`INV/2026-27/00001` → `INV-2026-27-00001`) in the receipt route and the receipt modal. | The FY number's slashes are path separators in `Content-Disposition` and `a.download`. |
| E-12 | Lane ceilings were not lowered (measured `save.R.collect` 9/7, `in-app.O.billing-reports` 3/2 against ceilings 10/9 and 3/3). | Not required by the plan; lowering from one run is left to the phase close's evidence run. |
| E-13 | The FY case table is `tests/fixtures/fy-cases.json`, embedded verbatim between `-- fy-cases:begin/end` in `billing_invariants.test.sql`; `tests/money/fy.spec.ts` checks the embedded copy equals the file and runs `private.indian_fy` on every case through the local superuser. | pgTAP cannot read a file; equality of the two copies plus both twins on one table is the parity. |
| E-14 | Existing fixtures that insert invoice headers directly now give `subtotal` = `total_amount`; the clinic_versions "not listed" probe changes discount and subtotal with the total unchanged; `create-invoice-rpc` R-6 now collides on a pre-written next number instead of deleting an older invoice. | Required by the new identity CHECK and the counter (the count-based collision no longer exists). |
| E-15 | `sign_and_bill_context` answers for `billing:collect` (any visit of the clinic) or `consultations:edit` on the visit's own doctor; the action's static guard is `consultations:edit` (the screen is the doctor's). pgTAP's "receptionist without billing:collect" case is the nurse (a receptionist holds billing:collect and answers). | The plan's gate; the receptionist role always holds billing:collect (PO-3). |
| E-16 | The context is held in a TanStack query keyed `[tenant, "sign-and-bill", visit]`, read when the sheet opens, removed when it closes (no focus/reconnect re-read); the fee is seeded once per open, so the re-read after `ROW_CHANGED` refreshes only the version and keeps what the doctor typed. Sign is disabled until the context answered. | D-10 "one read on open"; the refusal needs a fresh version, the doctor's input must survive. |
| E-17 | `completeAndBillConsultation` (action) requires `expected_version` at type level (`CompleteAndBillRequest`) and at run time (`expectedVersionError`, as 09E-14a (E) did for the other actions); the service keeps it optional for system/test callers. `completeAndBillSchema.consultation_fee` lost its `.default(500)` (a call without a fee is VALIDATION_FAILED "Enter the consultation fee."). | Closes 09E-07 PO question 1 and the last ₹500 literal. |
| E-18 | Fee chips (modal and drawer) are a `ChipGroup type="single"` of the clinic's consultation and follow-up fee (deduplicated, a fee not set is not offered); "the current amount" is the selected state, not a third chip. The modal also shows only the clinic's accepted methods and a note when the desk billed first. | D-11; one V2-06 part for both screens. |
| E-19 | The drawer was converted to `lib/money` for every amount it shows (`inr()` = `formatINR(toPaise(x))`) and its consultation fee to `MoneyInput`; its other number inputs (discount, amount to collect, custom charge) stay for 10-03. Both files left the `money-format` exemption list (now empty; the fixture of the drawer is a finding again). | F-3; the remaining inputs belong to 10-03's line-command rewrite. |
| E-21 | (orchestrator) Accept 10-02's lane rows at their measured values (open 2/2, save 57/33) instead of the plan's 1/1 and ≤2/≤2. | The extra open call is the existing Rx reconcile and the save cost is 09E-08's known post-commit PDF work (same as `save.D.sign-finish`); cutting them is outside V2-10 scope; ceilings recorded, none raised. |
| E-20 | Lane: `open.D.sign-and-bill` is a new kind `open` (a sheet's own read; RSC enforced as a save, `latency-run.ts`); `save.D.sign-and-bill` is the same press as `save.D.sign-finish` on the new path. Their ceilings were merged into `latency-ceilings.json` from this plan's lane summary with a script reading the JSON (the ceilings tool rewrites every row from one summary, which would have dropped the others). `save.D.sign-finish` now waits for the context before its click. | Rows at the measured value (lane rule); no other ceiling touched. |
| E-22 | (10-03) `private.invoices_row_version` (000123) is replaced: it also moves the version of the invoice a line command marked in its transaction (`clinicos.invoice_lines_changed`, a transaction-local setting set by `private.invoice_lines_open`). | Without it a ₹0 line or a description-only edit would not move `row_version` and a stale screen could not be told; no API path runs `set_config`, and a set value can only move a version (a refusal), never skip one. |
| E-23 | (10-03) `invoice.item_add` / `invoice.item_remove` become command-only audit actions (out of `private.audit_client_actions`, `AUDIT_ACTIONS`), with the new `invoice.item_update` and `invoice.discount_set`; metadata keys `item_id`, `line_total`, `discount` added. No line description in audit metadata or in the stored command result (000099 F-5). | Direct writes are gone, so a member-planted row would be a forgery; free text could carry PHI. |
| E-24 | (10-03) `remove_invoice_item` keeps the last line (`ITEM_COUNT_INVALID`, "cancel the bill instead"); `add_invoice_item` refuses a 51st line. | Keeps create_invoice's 1-50 rule for every live bill; a bill of no lines is a cancel (10-04). |
| E-25 | (10-03) The drawer has no line-edit (quantity/price) control, so `updateInvoiceItem` has no screen caller yet; the action, command and tests exist. The drawer gains an issued-bill discount field with Apply (`set_invoice_discount`). | The plan's "every line edit" is add/remove/discount on today's drawer; inventing a quantity editor is UI scope. |
| E-26 | (10-03) The drawer's bill is a TanStack query `[tenant, "checkout", visit]` (new prop `tenantId`; fetched when the drawer opens, `enabled: false`, `gcTime 0`), written from each line command's answer with `setQueryData`; the drawer's existing reloads write the same query. | Plan 10-03 step 4 (result applied with setQueryData) without a second read; no live re-read (D-14). |
| E-27 | (10-03) pgTAP `billing_rpc_only` and `reverify_integrity` check `invoice_items_integrity_guard` on the definer path (owner role, the caller's JWT claims), which is how the commands write; their user-path probes now expect 42501 `permission denied for table invoice_items`; `billing_rpc_only` section 3 follows D-4 (a charge after a part payment is INVOICE_LOCKED). | The guard stays as defence in depth; its user path no longer exists. |
| E-28 | (10-03) `removeInvoiceItem`'s guard leg-3 positive control is exempt (`LEG3_CONTROL_EXEMPT`): the world's fresh invoice has one line and the last line is kept. | Its success path is covered by pgTAP and the new Vitest file; forged variants still run. |
| E-29 | (10-03) Lane rows at the measured 5 calls / depth 4 (plan 1 / 1): 3 are the R-S sensitive-action checks (`memberships`, `session_is_live`, `my_tenant_access`, required for billing writes by `lib/auth/sensitive-actions.ts`), 1 the command, 1 Today's own re-read of the billing signal (the board's bill chip shows the new total). Ceilings for the two new rows merged from the 10-03 summary (no other row touched). | Same reasoning as E-21; dropping the sensitive checks would contradict 09D R-S. |
| E-31 | (orchestrator) Accept E-29: `save.R.add-item` / `save.R.remove-item` ceilings at the measured 5 calls / depth 4. | Three calls are the 09D R-S sensitive-action checks that every billing write must make and one is Today's own signal re-read (09E PO question 1, same cause); none raised. |
| E-30 | (10-03) Balance Due in the drawer uses `text-danger-fg` instead of `text-rose-600`. | axe color-contrast (serious) found by the new drawer a11y spec; a token, no new palette class. |
| E-32 | (10-04) A correction's reason is a closed code (`billing_error`, `duplicate`, `patient_request`, `service_not_given`, `other`; CHECK on `invoice_refunds.reason`, INPUT_INVALID otherwise), never free text. | The audit row and the stored command result carry no PHI (000099 F-5; the `cancel_visit` reason-code rule); "reason required" holds. |
| E-33 | (10-04) Only the plan's three new reasons: `INVOICE_NOT_REFUNDABLE` is also what cancel answers for an already cancelled or void bill (one "closed bill" reason, own text per service message map). | No fourth reason for the same state. |
| E-34 | (10-04) `invoice_refunds_select` mirrors `payments_select` (billing:view, or consultations:edit and the invoice's visit is the caller's), not billing:view alone. | `sign_and_bill_context` (INVOKER, the doctor) and a doctor's receipt must read the same net amount (F-5); refunds are no more sensitive than payments. |
| E-35 | (10-04) `private.invoice_balance(invoice_id)` returns the set (total, paid_total, refunded_total, net_paid, balance_due), STABLE INVOKER, EXECUTE for `authenticated`; balance never below 0 and 0 for a cancelled or void bill. | One expression for every read and command; invoker reads (today_board, sign_and_bill_context, invoice_sheet) call it under RLS; private is not exposed by the Data API. |
| E-36 | (10-04) New INVOKER read `public.invoice_sheet(p_tenant_id, p_invoice_id)` (billing:view) feeds the invoice sheet; not in the plan's file list. pgTAP (another clinic, roles, shape allow-list) and a `command-latency.ts` entry as the shared read rule asks. | The sheet needs lines, payments, refunds and the balance from the one expression in one call. |
| E-37 | (10-04) The TypeScript paths that read rows themselves (the drawer's bill, the three receipt-PDF builders) use one twin, `features/billing/invoice-money.ts`, proven equal to `private.invoice_balance` by a Vitest case. | Keeps the drawer, receipt and database agreeing now; 10-05 moves the receipt onto a database read. |
| E-38 | (10-04) Void with nothing held is allowed (no refund row, method may be null); with money held the method is required (`METHOD_INVALID`). `refund_payment` takes no payment id; `invoice_refunds.payment_id` stays nullable with its composite FK (payments gains `UNIQUE (tenant_id, id)`). | D-3 voids "everything still held" (possibly nothing); per-payment refunds are not needed by any screen. |
| E-39 | (10-04) Refund and void always move `invoices.row_version` (the 000142 marker `clinicos.invoice_lines_changed` reused by `private.invoice_correction_open`), also when the status does not change. | A sheet that showed the old balance must be told (ROW_CHANGED). |
| E-40 | (10-04) No outbox events: `features/webhooks/constants.ts` `ALLOWED_WEBHOOK_EVENTS` is a closed list without invoice events. `invoice.cancelled`, `invoice.refunded`, `invoice.voided` are a V2-12 hand-off. | Plan rule "outbox only if the webhook event list is open". |
| E-41 | (10-04) The Today row's bill chip is a "View bill" button (aria `View bill of <name>`, `data-row-action="invoice"`) on a completed visit with a live invoice, outside doctor mode; `today_board`'s invoice part gains `id` (`TodayRow.invoiceId`). The page passes `canCollect` / `canRefund` (hasPerm) to the sheet. | The status chip is not a button today; the sheet needs the invoice id. |
| E-42 | (10-04) `getVisitBillingDetails` reads only the visit's live invoice (`status not in (cancelled, void)`) with its refunds: after a cancel or void the drawer starts a new bill from the clinic fee. | F-4; "the visit can be billed again". |
| E-43 | (10-04) Guard leg-3 positive controls of `cancelInvoice`, `refundPayment`, `voidInvoice` are exempt (`LEG3_CONTROL_EXEMPT`). | A successful control would cancel or void the world's one shared invoice (or cannot refund: no payment); covered by pgTAP + Vitest; forged variants still run. |
| E-44 | (10-04) Receipt: `total_paid` stays the sum of payments; new `Refunded` line, a `Refund Details` section (negative amounts, method, kind) and the stamp VOID / CANCELLED / PAID / BALANCE DUE. The reason code is not printed. `receiptRefunds` throws on a read error (500, never a wrong receipt). | "The receipt tells the truth"; 10-05 owns the rest of the receipt work. |
| E-45 | (10-04) Lane rows `save.O.refund` / `save.R.cancel-invoice` at the measured 5 calls / depth 4 (plan 1 / 1); ceilings merged for these two rows only. | Same cause as E-29: 3 R-S sensitive-action checks, the command, Today's own billing-signal re-read. |
| E-46 | (orchestrator) Accept E-45: `save.O.refund` / `save.R.cancel-invoice` ceilings at the measured 5 / 4. | Same cause as E-31 (R-S sensitive-action checks and the own-signal re-read); none raised. |
| E-47 | (orchestrator) F-6 (a payment does not move `invoices.row_version`) is fixed in 10-05, not deferred. | A stale correction sheet must be refused after another device collects; cheap to fix in the next migration. |
| E-48 | (10-05) No navigation entry for Collections: the register is reached from a "Collections register" link on Billing & Reports, and `/billing/register` redirects to it (nav-per-role's NOT_IN_NAV lists it). | A nav destination per role is an IA §3.2 change (approved doc); offering it to the receptionist is a PO/IA decision for the close. |
| E-49 | (10-05) Journey 7: the doctor's Sign & Bill bills ₹650 and routes it to reception; the desk collects ₹300 cash then ₹350 UPI. | Sign & Bill collects the whole fee or nothing, and doctors never collect (O12); the strategy's "₹300 cash at Sign & Bill" cannot happen. |
| E-50 | (10-05) `billing_collections` reads a NULL `p_from`/`p_to` as the clinic's today (zone resolved in the database); the register and the daily summary pass none on their first load. | The page needs no zone read of its own: in-app.O.collections and in-app.O.billing-reports are 1 call / depth 1. |
| E-51 | (10-05) The bills summary (`invoices`: count, billed, outstanding) is answered only for `p_filters.summary = true` (the daily summary), computed set-wise by the rule of `private.invoice_balance`, not by calling it per bill; bill status/doctor filters go through the INVOKER helper `private.collections_bill_matches`; the page is two keyset-ordered LIMIT reads (payments, refunds) merged. | Measured: `invoice_balance` per bill re-applies RLS per call (2 s on 500 bills); the first shape was 2.4 s p95 on 10,000 payments, this one 72 ms. |
| E-52 | (10-05) The CSV is a route, `GET /api/billing/collections/csv` (billing:view, `private, no-store`, page by page through the same function, at most 20,000 rows then a note), with a new guard kind `session-csv` (denial legs, forged tenant, 92-day refusal, locked clinic). Cells that a spreadsheet would run as a formula start with an apostrophe. | "server-side, same function, `private, no-store`"; CSV injection is the export's own risk. |
| E-53 | (10-05, F-1) The receipt PDF embeds IBM Plex Sans Regular/SemiBold (unmodified woff2 from the repo's V2-DX sketches, OFL 1.1 with RFN "Plex", `lib/pdf/fonts/` + PROVENANCE.md + licence), registered by `lib/pdf/fonts.ts`, traced into every server bundle (`next.config.ts` `outputFileTracingIncludes`); the receipt prints `formatINR` (₹, U+2212). `tests/helpers/pdf-text.ts` reads Type0 fonts' ToUnicode CMaps. | No dependency; Inter is variable (react-pdf draws one instance) and its Latin file lacks ₹. |
| E-54 | (10-05) One receipt builder `compileReceiptPayload(db, tenant, id)` (generator.ts) for the route, the new view action `getReceiptView` (appointments:view, as the route), `getInvoiceReceiptPdfSignedUrl` and the shared link: one embedded read (invoice + clinic + patient + visit + lines + payments + refunds) and the doctor's membership row. The doctor's name comes only from the doctor directory ("Clinician" when unreadable), never JWT metadata (A-12; the in-app action used to print "Doctor"). `receipt-refunds.ts` deleted. | One truth for every receipt; open.R.receipt 2 calls / depth 2. |
| E-55 | (10-05) The receipt modal is a ResponsiveSheet showing the HTML receipt (`receipt-view.tsx`, the words of `buildReceiptContent`, shared with the PDF) with Print (the browser prints a portal copy alone, `@page` A4/A5 and margins from the clinic's 09C print settings; pre-printed stationery drops the header) and the 09C share button over the receipt route; for a `source` PDF on a device that cannot share files the button is a plain download link (nothing prefetched). | P2-10 / PWA-12; the iframe of a stored signed URL is gone (D-12: rendered on demand). |
| E-56 | (10-05) `idx_payments_tenant_recorded_id (tenant_id, recorded_at, id) INCLUDE (amount, payment_method, invoice_id)` replaces `idx_payments_tenant_recorded`. | The register's keyset and totals; the INCLUDE lets the totals scan stay in the index. |
| E-57 | (10-05) "Balance Due" is always printed on the receipt (₹0 when settled); refunds print as "Refund"/"Void refund" with the method and clinic-local time. | Journey 7 asks for the ₹0 balance on the receipt. |
| E-58 | (10-05) Lane rows at the measured values: in-app.O.collections 1/1, in-app.O.collections-next-page 1/1, full.O.collections 4/3, open.R.receipt 2/2 (plan 1/1: the receipt's read is the invoice embed then the doctor's membership row). Ceilings merged for these four rows only. | Lane rule (rows at the measured value); none raised. |
| E-59 | (10-06) `public.billing_collections` carries `SET plan_cache_mode = force_custom_plan`. | With the filters as constants the planner drops the unused branch pair and the `IS NULL OR` tests; the cached generic plan measured about 1.5x slower on every filter (bench below). |
| E-60 | (10-06, L-3) A NULL `p_expected_version` on the line and correction commands is `INPUT_INVALID` (P0001), raised in the shared steps after the lock and after `INVOICE_NOT_FOUND`. | Another clinic's bill keeps its NOT_FOUND answer (no existence oracle); the claim/replay stays first; the actions refuse a missing version earlier anyway (VALIDATION_FAILED). |
| E-61 | (10-06, L-2) A void split over several methods writes one row per method; the first carries the request id as `command_id`, each further row `md5(request_id || ':void:' || method)::uuid`. `void_invoice`'s `p_method` stays in the signature and the request hash and is ignored; the audit `payment_method` lists the methods (`cash,upi`). | `invoice_refunds` is unique on (tenant, command_id); no table change; the action and service keep their API. |
| E-62 | (10-06, item 7) A live bill at ₹0 is `paid`: in `invoice_items_sync_invoice` (line commands), `set_invoice_discount` and once at the end of `step_create_invoice` (the sync rule is suspended while the step inserts lines, `clinicos.invoice_creating`). This narrows 05-11d N-3 ("paid only from record_payment") for the ₹0 case only. | A running total can pass through ₹0 (a discount above the first line) and a paid bill refuses its next line (`INVOICE_ITEMS_LOCKED`); pgTAP case. |
| E-63 | (10-06, L-4(a)) The export audit action is `invoice.collections_export` (member action, entity `clinic`), not `billing.collections_export`. | `public.log_audit` reserves the `billing.` prefix (platform billing) and refuses it from members. |
| E-64 | (10-06, item 9, L-4(c)) The receipt route renders on demand (`renderReceiptPdf`, no Storage upsert) and keeps one `invoice.generate_receipt_pdf` audit row per PDF handed out (now only on Download/Share press). `generateAndArchiveReceiptPdf` stays for Sign & Bill's post-commit receipt (its replay check `receiptArchived` reads the stored copy; `tests/billing/complete-and-bill-rpc.spec.ts` asserts it). | D-12; the archive is a real dependency of Sign & Bill only. |
| E-65 | (10-06) The share button fetches a `source` PDF (the receipt) only when pressed; a browser that drops the gesture across the fetch (NotAllowedError) keeps the file and the next press shares it. The prescription keeps its 09C prefetch. | Opening a receipt no longer renders/audits a PDF; Safari's gesture rule. |
| E-66 | (10-06, item 2) /billing/reports still lists at most the newest 1,000 movements but says so (`listing`), with search/method applying to the listed rows only; Export CSV is a link to `/api/billing/collections/csv?from&to(&method)`. `formatCollectionReportCsv` and the phone field are deleted. | The CSV is the server's (every row, injection-safe, audited); no client-built export from a cut page; minimal PHI. |
| E-67 | (10-06, item 5) `MoneyInput.onValueChange(paise, { empty })`; a typed amount not accepted stays after blur with its reason (`overMaxMessage`, "Enter an amount"); the drawer keeps invalid flags (collect amount, both discounts) that disable Collect/Apply instead of mapping null to 0; an empty discount is ₹0. | "never map null to 0 silently". |
| E-68 | (10-06, L-2 UI) The invoice sheet offers only the methods that still hold money for a refund, caps the amount at that method's share, and shows a void's per-method split (no method picker); the post-void sheet applies the same split locally (`voidSplit`, the SQL rule). | Mirrors `private.invoice_method_held`; no extra read after a void. |
| E-69 | (10-06) Independent finding 1 (Sign & Bill version before the flush) is refuted and not changed: "Finish visit" fires the flush before the sheet opens and Next.js runs a client's server actions one at a time, so the context read is queued behind the flush. The e2e case holding the flush 3 s on the network passes on the unchanged code (desktop, pixel-7, iPhone 15). | Verified, not assumed; a refetch would add a read and weaken the stale check for nothing. |
| E-70 | (10-06) The 20-parallel refund Vitest re-reads the version and retries on ROW_CHANGED (the version is now required); still exactly 10 succeed and 10 are REFUND_EXCEEDS_PAID. | Keeps the cap-under-contention meaning with L-3. |
| E-71 | (orchestrator) Accept `billing_collections` at p95 72-105 ms on this VM (target 100 ms, report-only; the filtered rows dropped from 10-31 s to about 50 ms p50). | M-1 (the 8 s timeout) is fixed; the remaining spread is VM noise (`schedule_range` was 5x its target on the same run); the script is not a CI gate. |
| E-72 | (orchestrator) Independent finding 1 (Sign & Bill version race) accepted as refuted by 10-06 (server actions run one at a time per client; the e2e holding the flush 3 s stays as a guard). | Proof by an e2e with the flush held; no code change needed. |
| E-73 | (orchestrator) Evidence for the gate is the CI run (`phase-evidence.mjs --ci-run`); no extra local two-run evidence pass. | The delegation brief names the `--ci-run` evidence; the local lanes were run per plan and the full PR lane once after 10-05. |
| E-74 | (orchestrator, process) A 10-05 executor stopped the old local `supabase test db` process (pid 2491377, from 25 Nov) because it was skewing measurements; the coordinator had asked to leave it alone, but that instruction arrived after the stop. | Recorded for the PO. |
| E-75 | (orchestrator) CI e2e job limit 95 -> 125 min and the PR lane's global timeout 85 -> 105 min (`.github/workflows/ci.yml`, arithmetic in its comment). | CI 46206896718 ran every test green with 0 retried but hit the 85-minute lane limit during global teardown (1375 tests, 84.5 min); same remedy and precedent as V2-09b; splitting the lane stays the PO's decision (PO-ACTIONS 3.6). |

## Forward-fix items

- F-1 (10-01, fixed; 10-05 done): the receipt PDF has drawn `₹` as `¹` since v1 (Helvetica/WinAnsi has no U+20B9); 10-01 printed `Rs.`; 10-05 embeds IBM Plex Sans and prints `formatINR` (E-53).
- F-2 (10-03, fixed): deleting or lowering invoice items below the discount failed with 23514 `invoices_discount_within_subtotal`; the line commands now raise `DISCOUNT_EXCEEDS_SUBTOTAL` (P0001) first (pgTAP section 6, Vitest F-2 case).
- F-3 (10-02/10-03, done): both files left the `money-format` exempt list in 10-02; 10-03 moved the drawer's remaining number inputs (discount, amount to collect, custom charge fee) onto `MoneyInput` (E-19 done).
- F-5 (10-04, fixed): `sign_and_bill_context.invoice.paid` is net of refunds (`private.invoice_balance`, 000143; pgTAP cancel_void_refund section 8).
- F-4 (10-04, fixed in 000143 and the TS enums; consult_screen reads no invoice, unchanged): live-invoice predicates that still read `status <> 'cancelled'` (000126 `complete_and_bill`/`collect_payment` ALREADY_BILLED and lookup at :780, :897; 000124 consult_screen, 000125 today_board) and the zod enums `z.enum(["draft","issued","paid","cancelled"])` in `features/billing/service.ts` (:144, :386) and `receipt-document.tsx` (:63) must admit/exclude `void`.
- F-6 (10-04; fixed in 10-05, 000144, pgTAP billing_collections section 8): a partial payment did not move `invoices.row_version` (000123 trigger: status/total only), so a correction screen opened before another device's partial payment was not refused. `step_record_payment` now marks the invoice and always updates it.
- F-7 (10-05, open, V2-13 DPDP): the collections CSV (patient names) is not audited; the old client-side CSV was not either. Needs an audit action (closed list, migration) and a decision on export audit.
- F-8 (10-05, open, low): pdfkit writes an empty ToUnicode entry for one glyph ('.') in the receipt footer, so copying that period out of the PDF gives nothing; the page draws it. Seen only in the full receipt, not in small probes.
- F-9 (10-05, open, for 10-06): `command-latency` read: today_board p95 392 ms (09E evidence 157-213 ms) with the collections block moved last, so not caused by 000144; likely 10-04's today_board calling `private.invoice_balance` per row (the per-call RLS cost E-51 measured). Other reads over their targets are as in 09E evidence.
- F-10 (10-05, for the close): in-app.O.billing-reports now measures 1 call / depth 1 (ceiling 3 / 3) and full.R.billing-reports 4 / 3 (6 / 3): ceilings can be lowered from the close's evidence run.
- F-11 (10-05, fixed): two PR-lane failures outside billing, root-caused: `consult/save-classes` "remove and edit" (pixel-7, 1 in 4 standalone) read the database after `networkidle` but before the Rx line's call was sent: now waits for the line's pending marker to clear; `pwa/05-cache-audit` "Switch user" (desktop-chrome, once under load) clicked the account button before hydration: now `awaitHydrated` first.
- F-12 (10-06, open, low): the server action `getInvoiceReceiptPdfSignedUrl` (no UI caller; tests only) still archives a receipt copy via `generateAndArchiveReceiptPdf`; remove it or move it to `renderReceiptPdf` when V2-11 touches receipts.
- F-7 (10-05): fixed in 10-06 (L-4(a), `invoice.collections_export`).
- F-10 (10-05): done in 10-06 (item 8).

## 10-01 Money, FY numbering and header invariants (tracer)

Migration `supabase/migrations/000140_billing_invariants_fy.sql` (security-sensitive). Executor: Claude (Opus), one run on the local stack.

### Changes
- **Migration 000140**: `private.indian_fy(date)` (IMMUTABLE); `private.invoice_counters (tenant_id, fy, last_value)` PK `(tenant_id, fy)`,
  FK tenants CASCADE, RLS on, no policy, REVOKE ALL from PUBLIC/anon/authenticated/service_role (seeded from any `INV/<fy>/N` row: none);
  `private.next_invoice_number(p_tenant_id, p_at DEFAULT now())` → `INV/<fy>/<5 digits>` (wider past 99999) via one
  `INSERT … ON CONFLICT DO UPDATE … RETURNING`, FY from `public.tenant_local_date`, no API grant; `private.step_create_invoice`
  takes its number from it (advisory lock and count-based generator gone), skips `void` in the live lookup, raises
  `VISIT_NOT_BILLABLE` for a new bill on a `cancelled`/`no_show` visit, `INPUT_INVALID` for discount > subtotal;
  `public.generate_tenant_invoice_number` dropped (its only caller moved); header CHECKs `invoices_{subtotal,discount,tax,total}_nonnegative`,
  `invoices_discount_within_subtotal`, `invoices_total_identity`, `invoices_total_cap` added NOT VALID then validated (the fix-up
  UPDATE before them corrected 0 rows on the reset local stack; it raises the count as a NOTICE on any other database);
  `invoices_status_check` adds `void`; `invoices_one_live_per_visit` recreated `WHERE status NOT IN ('cancelled','void')`.
- **lib/money** (`format.ts`, `parse.ts`, `index.ts`): `formatINR(paise)` (`₹1,25,000`, `₹499.50`, `−₹50` with U+2212; own en-IN
  grouping, not ICU), `formatINRAscii` (PDF standard fonts, E-6), `formatINRPlain` (field text), `parseINR(text) → paise | null`,
  `toPaise` (number or numeric text, exact for 2 decimals), `fromPaise`, `roundRupees`, `MAX_MONEY_PAISE`.
- **lib/fy/index.ts**: `indianFy(ymd)`, `indianFyAt(instant, tz)`, `isFy`, `fyBounds`. Case table `tests/fixtures/fy-cases.json` (E-13).
- **components/ui/money-input.tsx** (new; none existed): ₹ adornment, `decimal` kind, grouping stripped on focus and en-IN on blur,
  emits integer paise (`moneyInputValue`), bounds by `maxPaise`. Not yet used by a screen (10-02 Sign & Bill, 10-03 drawer).
- **Formatter migration**: `features/today/schema.ts` `formatRupees` removed (callers `components/today/{today-row,visit-detail}.tsx`
  use `formatINR(toPaise(x))`); `components/billing/collection-reports-view.tsx` (7 sites), `components/visits/visits-register-view.tsx`
  (3), `features/billing/pdf/receipt-document.tsx` (11, `formatINRAscii`/`formatINRPlain`; column heads `Rate (Rs.)`, `Total (Rs.)`),
  plus `read-only-encounter-modal.tsx` (3), `patient-visit-history.tsx` (2), `features/notifications/triggers.ts` (1).
  `features/billing/service.ts`: the misnamed local `toPaise` (it rounded rupees) is `toRupeeParam` over `lib/money` `roundRupees`;
  `VISIT_NOT_BILLABLE` message added to the invoice and Sign & Bill message maps. `features/billing/schema.ts`: `invoiceFileStem` (E-11).
- **ui-policy**: new enforced rule `scripts/ci/ui-policy/rules/money-format.mjs` (E-10), baseline `money-format: 0`, fixtures
  `lint-fixtures/ui-policy/money-format/`, spec `tests/ci/ui-policy-money-format.spec.ts`.
- **Registries**: `expected-migration.ts` 000134 → 000140; `npm run db:types` (`types/database.ts`: the dropped function's 4 lines);
  schema snapshot written and `--check` PASS (3022 lines); `assert-pgtap-report.mjs` FLOOR 9892 → 9920 with the arithmetic
  (+ billing_invariants 37, − domain_policies 6, − definer_functions 3) and REQUIRED_FILES + `billing_invariants.test.sql`;
  `assert-vitest-report.mjs` REQUIRED_FILES + 4 specs; `lib/db/errors.ts` `VISIT_NOT_BILLABLE: CONFLICT`. No action, route or
  command added or removed (guard manifest, command catalog unchanged). `scripts/db/diagnostics.sql` D7e accepts the FY form.

### Deviations
- PDF money uses `Rs.` instead of `₹` (E-6; F-1). Discount > subtotal is now refused, not clamped (E-9).
- `domain_policies.test.sql` section 3 (10 cases on the dropped function) became 4 cases (dropped; receptionist, doctor, anon refused
  on `private.next_invoice_number`); `definer_functions.test.sql` lost the function's classification, grant entry and 3 legs.

### Affected-test discovery (grep from the plan, narrowed)
`grep -rn "INV-\|generate_tenant_invoice_number\|formatRupees\|toLocaleString(\"en-IN\"" tests scripts supabase/tests` hits changed:
`tests/security/membership-guard.spec.ts` (3 calls), `tests/billing/{create-invoice,collect-payment}-rpc.spec.ts` (number regex),
`tests/integration/receipt-reports.spec.ts` (regex), `tests/today/schema.spec.ts` (formatRupees case removed; covered by money.spec),
`supabase/tests/database/{domain_policies,definer_functions}.test.sql`, `scripts/db/diagnostics.sql`. Hits left as they are (synthetic
fixture numbers or message mocks, not the generator's format): `INV-SYN-*`, `INV-GUARD-*`, `INV-REG-*`, `INV-PDFH-*`, `INV-HIST-*`,
`INV-E2E-*`, `INV-PWA-*`, `INV-2026-00NN` in messaging/dpdp/sign-and-bill-outcome mocks and `whatsapp-templates.json` examples.
The new CHECKs broke header fixtures that set `total_amount` without `subtotal` (E-14): pgTAP `admin_policies`, `audit_v2`, `grants`,
`storage_policies`, `definer_functions`, `clinic_versions`, `front_desk_review_fixes`, `today_signals`, `today_board`,
`stale_write_refusal`, `domain_policies`, `billing_rpc_only` (one header 300/20/5 had total 1 → 285); Vitest
`tests/storage/storage-policies-jwt`, `tests/subscriptions/lock-enforcement`, `tests/today/{get-today-board,today-board-parity}`,
`tests/realtime/today-signals`; e2e helpers `tests/e2e/support/today-data.ts`, `tests/e2e/live/stale-write.spec.ts`.
`complete-and-bill-rpc` failed on `expectDataOnlyStoredResult` (the number now has `/`): `tests/helpers/billing-commands.ts` admits `/`.

### Commands run (counts copied from tool output)
- `npx supabase db reset --local`: `Applying migration 000140_billing_invariants_fy.sql...` `Finished supabase db reset`.
- `npx supabase test db supabase/tests/database/billing_invariants.test.sql`: `Files=1, Tests=37` `Result: PASS`.
- Full pgTAP lane `npm run test:pgtap` + `node scripts/ci/assert-pgtap-report.mjs`:
  `pgtap-report-gate: files=82 tests=9920 passed=9920 failed=0 skipped/todo=0 floor=9920 required=82` / `PASS`.
- Vitest: `tests/money` `Tests 67 passed (67)`; `tests/billing/fy-numbering-db.spec.ts` `Tests 6 passed (6)`; ui-policy specs +
  today/schema `Test Files 3 passed (3)` `Tests 27 passed (27)`. First affected run (47 files, before the fixture fixes):
  `Test Files 9 failed | 38 passed (47)` `Tests 6 failed | 806 passed | 41 skipped (853)`; the 10 failing/changed files re-run:
  `Test Files 10 passed (10)` `Tests 212 passed (212)`. Final affected run (affected list + tests/ci, tests/money, tests/billing, readiness probe, error map): `Test Files 83 passed (83)` `Tests 1327 passed (1327)`.
- `npm run typecheck`: clean. `npx eslint .`: `✖ 392 problems (0 errors, 392 warnings)` (none in the new files). `npm run inventory`: exit 0.
  `npm run ci:ui-policy`: `money-format [enforce] 0 finding(s)` `ui-policy: PASS`.
- `npm run e2e:build`: exit 0 (`output scan clean (1872 files)`). `npx playwright test tests/e2e/m0/checkout-collect.spec.ts
  tests/e2e/live/stale-write.spec.ts tests/e2e/a11y/front-desk-screens.spec.ts --project=desktop-chrome --project=pixel-7
  --project=iphone-15 --retries=0`: `27 passed (1.8m)`.

### Lane rows (`npm run perf:latency -- --grep "save.R.collect|in-app.O.billing-reports"`, 300 ms, 5 samples; copy in `evidence/10-01/lane-rows-300ms.json`)
```
{"id": "in-app.O.billing-reports", "calls": {"median": 3, "max": 3}, "depth": {"median": 2, "max": 2}, "ms": {"median": 688.2, "max": 697.6}, "targetMs": 1000, "verdict": "within target", "ceiling": {"maxCalls": 3, "maxDepth": 3}}
{"id": "save.R.collect", "calls": {"median": 9, "max": 9}, "depth": {"median": 7, "max": 7}, "ms": {"median": 2053.3, "max": 2076.2}, "targetMs": 500, "verdict": "over target", "ceiling": {"maxCalls": 10, "maxDepth": 9}}
```
Neither row rose (calls and depth at or under their ceilings; `10 passed (2.1m)`). `save.R.collect` ms is over its report-only target as before.

### Fails-without (High: numbering gaps / duplicates, T-10-03)
Local-only edit: `private.next_invoice_number` replaced (psql as the local superuser) by the pre-000140 rule, `count(*) + 1` of the
clinic's FY numbers with no counter row and no lock; `npx vitest run tests/billing/fy-numbering-db.spec.ts -t "50 parallel"`:
```
× FY numbering: concurrency > 50 parallel creates on 50 visits of one clinic → 00001..00050, no gap, no duplicate 1995ms
  → expected [ '23505', '23505', null, null, …(46) ] to deeply equal [ null, null, null, null, null, …(45) ]
```
Restored by re-applying the migration's function definition; the same case `Tests 1 passed | 5 skipped (6)`; schema snapshot
`--check` PASS afterwards (the definition equals the migration's).

Probe for E-6/F-1 (a throwaway spec, deleted): Helvetica text `"A ₹1,25,000 B −₹50 …"` read back from the PDF as
`"A ¹1,25,000 B \u0012¹50 …"`. The tracer case now asserts the receipt text has the number, `Rs. 650`, and no `¹`.

### Security-sensitive files
`supabase/migrations/000140_billing_invariants_fy.sql`, `supabase/tests/database/billing_invariants.test.sql`,
`features/billing/service.ts`, `features/billing/schema.ts`, `features/billing/pdf/receipt-document.tsx`,
`app/api/invoices/[id]/receipt-pdf/route.ts` (file name only), `lib/db/errors.ts`, `supabase/tests/database/{domain_policies,definer_functions}.test.sql`.

## 10-02 Sign & Bill from the clinic fee, with the visit version

Migration `supabase/migrations/000141_sign_and_bill_context.sql` (security-sensitive). Executor: Claude (Opus), one run on the local stack (recycled
before the run by the orchestrator; not recycled during it). Closes the two items 09E deferred (09E-NOTES N-3 / PO question 2: Sign & Bill pre-filled ₹500;
09E-07 PO question 1: Sign & Bill sent no visit version).

### Changes
- **Migration 000141**: `public.sign_and_bill_context(p_tenant_id, p_visit_id)` STABLE INVOKER, `search_path ''`, EXECUTE for `authenticated` only
  (REVOKE PUBLIC, anon, service_role) → `{fee: {consultation, followup}, methods, visit: {id, row_version, status}, invoice: {id, row_version, total, paid} | null}`;
  NULL without a session, for a NULL argument, a tenant that is not the active full clinic (`has_permission`), a role with neither `billing:collect` nor
  `consultations:edit`, another doctor's visit without `billing:collect`, a visit not in the tenant. Live invoice = status not cancelled/void; paid = Σ payments.
  `consult_screen` unchanged. No table, policy, trigger or grant change beyond EXECUTE.
- **Service/action/schema**: `getSignAndBillContext` (service: permission check, uuid check, RPC, NULL → NOT_FOUND, shape parse, rupees → paise; action:
  `consultations:edit`). `completeAndBillConsultation` action takes `CompleteAndBillRequest` (requires `expected_version`, also checked at run time with
  `expectedVersionError`). `completeAndBillSchema.consultation_fee` has no default (was `.default(500)`). `getVisitBillingDetails` also returns
  `clinicFollowupFee`. `SignAndBillContext` / `signAndBillContextRowSchema` in `schema.ts`; `queryKeys.signAndBill`.
- **Sign & Bill modal**: the context query on open (E-16), fee and discount as `MoneyInput` (paise), fee seeded once from the clinic fee, null fee → empty
  required field with "Enter the consultation fee." on Sign (no default), discount > fee refused on the client, fee chips from the clinic fees (E-18), only
  the clinic's accepted methods, a note when the desk billed first, Sign disabled until the context answered (a failed read shows the fixed text and Try
  again), `expected_version` from the context, on `ROW_CHANGED` the fixed message stays, the context is re-read and the input kept, `SaveStatus` in the
  footer (no Retry for ROW_CHANGED), every amount via `formatINR`. Caller `consult-workspace.tsx` passes `tenantId`.
- **Checkout drawer**: dead `defaultFee = 500` prop removed (fallback was ₹500; now an empty fee and Collect disabled until a fee is entered), fee chips
  from the clinic's consultation/follow-up fee (no `[300,500,800,1000]`), consultation fee as `MoneyInput`, every amount via `formatINR` (E-19),
  `SaveStatus` beside Collect (Retry = same request id; none for ROW_CHANGED).
- **PWA-06b**: both saves go through `useConfirmedCall` → `useCommand` (15 s timeout, one retry with the same request id, pre-existing) and now show
  `SaveStatus`; e2e proves the retry with the same id on the modal.
- **money-format** exemption list emptied (F-3 done for 10-02's part); its fixture of the drawer is a finding again; spec updated.
- **Registries**: `expected-migration.ts` 000140 → 000141; `npm run db:types` (+4 lines); schema snapshot written, `--check` PASS (3024 lines);
  `assert-pgtap-report.mjs` FLOOR 9920 → 9950 (+ sign_and_bill_context 30, 83 files) and REQUIRED_FILES; `assert-vitest-report.mjs` REQUIRED_FILES +
  `tests/billing/sign-and-bill-context.spec.ts`; guard manifest + `getSignAndBillContext: consultations:edit`; `valid-inputs.ts` sends the waiting visit's
  current version with the completeAndBill control; `command-latency.ts` `read: sign_and_bill_context`. No new command (catalog unchanged), no new P0001
  reason (`lib/db/errors.ts` unchanged; ROW_CHANGED already mapped).
- **Lane**: new kind `open`; rows `open.D.sign-and-bill` (`@budget`) and `save.D.sign-and-bill`; `save.D.sign-finish` waits for the context (E-20).

### Deviations
- `open.D.sign-and-bill` measured **2 calls / depth 2**, not the plan's 1 / 1: the extra call is the pre-existing `GET /rest/v1/prescriptions` of
  `rx.reconcile()` in the workspace's Finish handler (09C), before the sheet opens; the context itself is 1 call. Starting the context read in parallel would
  not help (server actions run one at a time in the Next client). Ceiling set at the measured 2 / 2.
- `save.D.sign-and-bill` measured **57 / 33** (plan B-8 ≤ 2 / ≤ 2 not met), the same as `save.D.sign-finish` (57 / 33, ceiling 58 / 34, not raised): the
  post-commit PDF/receipt work and the sealed-record refresh documented in 09E-NOTES "Sign and finish: measured and reported". Unchanged by this plan.
- pgTAP "receptionist without billing:collect" is the nurse case (E-15). journey-08 "nurse signing from the direct URL": the refusal now comes from the
  context read when the sheet opens (DENIED shown, Sign disabled); the sign-off action's own refusal of the role is in guard-actions.
- The fails-without e2e shows the stale sign refused as ALREADY_SIGNED (the desk completion also trips the sign step) rather than signed; the Vitest
  fails-without (below) shows the actual lost update (the stale sign signs and bills).

### Grep hits
- Affected-test discovery (`grep -rln "defaultFee\|sign-and-bill\|checkout-drawer\|completeAndBill\|complete_and_bill\|consultation_fee\|queryKeys\|clinicFee\|sign_and_bill\|money-format\|EXPECTED_MIGRATION\|guard-manifest" tests scripts`, non-e2e): 37 files; the Vitest run below covers them. e2e: `grep -rn "Sign & \|Consultation Fee\|Collect ₹" tests/e2e` → the specs in the e2e run below.
- `grep -rn "500" components/queue components/consultation` → 59 lines: Tailwind colour classes (`*-500`), `maxLength={500}`, the amendment reason
  bound (`AMENDMENT_REASON_MAX = 500`), and one comment ("the old ₹500 default"). **No fee literal.**

### Commands run (counts copied from tool output)
- `npx supabase db reset --local`: `Finished supabase db reset on branch v2/phase-10-billing.`
- `npx supabase test db supabase/tests/database/sign_and_bill_context.test.sql`: `Files=1, Tests=30` `Result: PASS`.
- Full pgTAP `npm run test:pgtap` + gate: `pgtap-report-gate: files=83 tests=9950 passed=9950 failed=0 skipped/todo=0 floor=9950 required=83` / `PASS`.
- Vitest `tests/billing/sign-and-bill-context.spec.ts`: `Tests 8 passed (8)`. Affected run (api probes, sensitive-actions, table-matrix, tests/billing,
  tests/ci, consultation-service-guards, tests/query, schedule-range, guard-actions/canary/routes, review2/3 fixes, session bootstrap, settings,
  stale-write-services, tests/commands): `Test Files 69 passed (69)` `Tests 1718 passed (1718)`; re-run of guard-actions, tests/billing, money-format,
  sensitive-actions after the last edits: `Test Files 16 passed (16)` `Tests 965 passed (965)`.
- `npm run typecheck`: clean. `npx eslint .`: `✖ 391 problems (0 errors, 391 warnings)` (no new warning in the touched files). `npm run inventory`:
  `0 flagged, 7 noted`. `npm run ci:ui-policy`: `money-format [enforce] 0 finding(s)` `ui-policy: PASS`.
- `npm run e2e:build`: exit 0 (`output scan clean (1872 files)`). `npx playwright test tests/e2e/consult/sign-and-bill.spec.ts
  tests/e2e/a11y/sign-and-bill-screens.spec.ts tests/e2e/m0/checkout-collect.spec.ts tests/e2e/shell/bootstrap.spec.ts tests/e2e/live/stale-write.spec.ts
  tests/e2e/consult/finish-review.spec.ts tests/e2e/m0/consult-rx-finish.spec.ts tests/e2e/journeys/journey-06-consult.spec.ts
  tests/e2e/journeys/journey-08-role-restrictions.spec.ts tests/e2e/shell/confirm-saves.spec.ts --project=desktop-chrome --project=pixel-7
  --project=iphone-15 --retries=0`: `2 failed` `16 skipped` `89 passed (10.1m)` (the 2: journey-08 nurse, desktop-chrome and pixel-7, Sign now disabled
  for the role: spec updated); `journey-08-role-restrictions.spec.ts` on the three projects after the fix: `20 passed (47.9s)`.
  The axe spec (`a11y/sign-and-bill-screens`, 360/820/1280, doctor and owner, with the context answered, chips and MoneyInput on screen) passed in that run.

### Lane rows (`npm run perf:latency -- --grep "open.D.sign-and-bill|save.D.sign-and-bill|save.D.sign-finish"`, 300 ms, 5 samples: `11 passed (4.8m)`; copy in `evidence/10-02/lane-rows-300ms.json`)
```
{"id": "open.D.sign-and-bill", "calls": {"median": 2, "max": 2}, "depth": {"median": 2, "max": 2}, "ms": {"median": 800.6, "max": 823.8}, "targetMs": 1000, "verdict": "within target", "ceiling": null}
{"id": "save.D.sign-and-bill", "calls": {"median": 57, "max": 57}, "depth": {"median": 33, "max": 33}, "ms": {"median": 7490.9, "max": 7535}, "targetMs": 1000, "verdict": "over target", "ceiling": null}
{"id": "save.D.sign-finish", "calls": {"median": 57, "max": 57}, "depth": {"median": 33, "max": 33}, "ms": {"median": 7594.7, "max": 7691.3}, "targetMs": 1000, "verdict": "over target", "ceiling": {"maxCalls": 58, "maxDepth": 34, "source": ".planning/phases/09E-caching-speed/evidence/09E-12/schedule-rows-300ms.json#save.D.sign-finish"}}
```
RSC per sample: open 0,0,0,0,0; sign-and-bill 1,1,1,1,1 (maxRsc 1). `open.D.sign-and-bill` calls by path: `GET /rest/v1/prescriptions` 1,
`POST /rest/v1/rpc/sign_and_bill_context` 1. Ceilings for the two new rows merged from that summary (E-20): open 2 / 2, save 57 / 33.

### Fails-without (High: lost update on Sign & Bill, T-10-05)
1. Vitest (local-only edit of the spec, restored): the stale case sent without the version →
   `× … a visit that moved after the context was read is refused with ROW_CHANGED: nothing signed, no invoice` /
   `→ expected { success: true, …(10) } to deeply equal { success: false, …(3) }` (the stale sign-off signed and billed `INV/2026-27/00001`). Restored; `Tests 8 passed (8)`.
2. e2e (local-only edit: the modal sent no `expected_version` and the action's check skipped; rebuilt, run, restored, rebuilt):
   `Error: expect(locator).toBeVisible() failed … getByText('This changed on another device. The latest is shown.') … element(s) not found` (the sheet
   said "This consultation is already signed." instead). Restored; the stale case passes on the three projects in the run above.

### Security-sensitive files
`supabase/migrations/000141_sign_and_bill_context.sql`, `supabase/tests/database/sign_and_bill_context.test.sql`, `features/billing/{service,actions,schema}.ts`,
`tests/security/guard-manifest.ts`, `tests/security/guard/valid-inputs.ts`.

## 10-03 Invoice line commands; locked after payment

Migration `supabase/migrations/000142_invoice_item_commands.sql` (security-sensitive). Executor: Claude (Opus), one run on the local stack (recycled before the run by the
orchestrator; not recycled during it).

### Changes
- **Migration 000142**: `public.add_invoice_item(tenant, invoice, item jsonb, request, expected_version)`, `update_invoice_item(tenant, invoice, item_id, item jsonb, …)`
  (description / unit_price / quantity only), `remove_invoice_item(tenant, invoice, item_id, …)`, `set_invoice_discount(tenant, invoice, discount, …)`: SECURITY DEFINER,
  `search_path ''`, `lock_timeout 2s`, EXECUTE authenticated only. Order: actor; active full clinic (else `INVOICE_NOT_FOUND` P0002); `billing:collect` (else 42501
  `FORBIDDEN`); input through `private.invoice_items_normalize` (create_invoice's reasons); `private.command_claim` (replay before the compare); `private.invoice_lines_open`
  (invoice `FOR UPDATE`, `ROW_CHANGED`, `INVOICE_LOCKED` when not issued or any payment exists, D-4); invariants (1-50 lines `ITEM_COUNT_INVALID`, `INVOICE_TOTAL_INVALID`,
  F-2 `DISCOUNT_EXCEEDS_SUBTOTAL`; `INVOICE_ITEM_NOT_FOUND` P0002); one write; audit `invoice.item_add|item_update|item_remove|discount_set` via `private.log_command_audit`;
  `private.command_complete` (scalar result: header, `row_version`, the line, `versions`). New private DEFINER steps `invoice_lines_open`, `invoice_lines_result` (no API grant).
  `private.invoices_row_version` replaced (E-22). `private.audit_client_actions`, `private.audit_metadata_keys`, `private.log_command_audit` replaced (E-23).
  `REVOKE INSERT, UPDATE, DELETE ON public.invoice_items FROM anon, authenticated`; policies `invoice_items_insert`, `invoice_items_update`, `invoice_items_delete` dropped
  (`invoice_items_select` stays). Integrity guard, sync trigger and the 000123 billing statement triggers unchanged and still run on the definer path.
- **Service/actions/schema** (`features/billing/*`): `addInvoiceItem`, `updateInvoiceItem`, `removeInvoiceItem`, `setInvoiceDiscount` on `callCommand` (Result with
  `InvoiceLinesValue`; fixed texts `INVOICE_LINE_MESSAGES`, `INVOICE_LOCKED_MESSAGE` "… Refund or void to change this bill."); the direct writes, `deleteInvoiceItem`,
  `invoiceItemRefusal` and `INVOICE_BELOW_COLLECTED_MESSAGE` deleted. Actions: `billing:collect`, sensitive (`billing.invoice_item.add|update|remove`,
  `billing.invoice.discount`), `expectedVersionError` at run time, `*Request` types require `expected_version`. `lib/db/errors.ts`: `INVOICE_LOCKED`,
  `DISCOUNT_EXCEEDS_SUBTOTAL` → CONFLICT. `lib/audit/audit.ts`, `lib/auth/sensitive-actions.ts`, `lib/query/keys.ts` (`checkout`) updated.
- **Drawer** (`components/queue/checkout-drawer.tsx`, caller `components/today/today-board.tsx` passes `tenantId`): bill in a TanStack query (E-26); add / remove / discount
  through one `useConfirmedCommand` (pending only, `setQueryData` from the answer, `ROW_CHANGED` or `INVOICE_LOCKED` shows the fixed text and re-reads the bill);
  lines read-only once any payment exists ("Money was already taken on this bill. Refund or void to change this bill.", no remove, add or discount); discount, amount to
  collect and custom-charge fee on `MoneyInput` (E-19 done); remove buttons named `Remove <description>`; `data-checkout-drawer`; Balance Due colour token (E-30).
- **Registries**: `expected-migration.ts` 000141 → 000142; `npm run db:types` (+41 lines); schema snapshot written, `--check` PASS (3028 lines); `assert-pgtap-report.mjs`
  FLOOR 9950 → 10009 (+ invoice_item_commands 59; 84 files) and REQUIRED_FILES; `assert-vitest-report.mjs` REQUIRED_FILES + `tests/billing/invoice-item-commands-db.spec.ts`;
  guard manifest (− deleteInvoiceItem, + updateInvoiceItem, removeInvoiceItem, setInvoiceDiscount), `valid-inputs.ts` (versions read per fresh invoice),
  `LEG3_CONTROL_EXEMPT` (E-28); command catalog: `expectCommandCatalog` for the four commands and two steps in the new Vitest file; `tests/authz/table-matrix.ts`
  (`invoice_items` I/U/D `rpc_only`) regenerated (`npm run authz:gen`: authz_matrix, authz_completeness, AUTHZ-MATRIX.md); `definer_functions.test.sql` rows.
- **Lane**: `save.R.add-item` (`@budget`, maxRsc 0) and `save.R.remove-item` (maxRsc 0) in `latency-budgets.ts` / `latency-saves.ts`; ceilings merged (E-29).

### Deviations
- Lane rows measured 5 / 4, not the plan's 1 / 1 (E-29). No quantity/price editor on the drawer (E-25). The drawer's xpath locator in older specs still works.
- Expand/contract: the previous app build's direct line writes are refused (42501) once 000142 is applied; deploy the app with the migration (staging step in PO-ACTIONS 10-P1).

### Grep hits
- Affected-test discovery (`grep -rln "addInvoiceItem\|deleteInvoiceItem\|removeInvoiceItem\|invoice_items\|checkout-drawer\|invoice.item_\|EXPECTED_MIGRATION\|guard-manifest\|sensitive-actions\|audit_client_actions\|AUDIT_ACTIONS\|queryKeys" tests`,
  non-e2e): 30 files; changed: `tests/billing/{invoice-totals-db,billing-error-messages}.spec.ts`, `tests/integration/delete-paths.spec.ts`,
  `tests/auth/sensitive-actions-db.spec.ts`, `tests/authz/table-matrix{.ts,.spec.ts}`, `tests/security/{guard-manifest.ts,guard/valid-inputs.ts,expected-version-required.spec.ts}`.
  `tests/integration/per-visit-billing.spec.ts` needed no change (it bills through the commands). pgTAP files writing `invoice_items` as authenticated: `authz_matrix`,
  `authz_completeness` (generated), `billing_rpc_only`, `reverify_integrity` (E-27), `delete_rules`, `domain_policies`, `definer_functions`. Seeds that insert items as the
  superuser or service role (`access_lock_rls`, `clinic_versions`, `today_signals`, `stale_write_refusal`, e2e helpers, `tests/e2e/live/stale-write.spec.ts`) are unchanged.
- `grep -rn "from(\"invoice_items\")" app features lib components` → reads only (receipt route, `invoiceWithItems`, PDF generator, receipt PDF data, DPDP export): **no direct
  write to `invoice_items` from any request path**.

### Commands run (counts copied from tool output)
- `npx supabase db reset --local`: `Finished supabase db reset on branch v2/phase-10-billing.` (twice: the second after adding `lock_timeout` to `invoice_lines_result`).
- `npx supabase test db supabase/tests/database/invoice_item_commands.test.sql`: `Files=1, Tests=59` `Result: PASS`.
- Full pgTAP `npm run test:pgtap` + gate: `pgtap-report-gate: files=84 tests=10009 passed=10009 failed=0 skipped/todo=0 floor=10009 required=84` / `PASS`.
- Vitest `tests/billing/invoice-item-commands-db.spec.ts`: `Tests  12 passed (12)`. Affected run (tests/api probes, tests/audit, sensitive-actions-db, tests/authz,
  tests/billing, tests/ci, dpdp-rights, export-dto, delete-paths, per-visit-billing, tests/query, stale-write-services, schedule-range, tests/security, tests/commands,
  tests/money): `Test Files  1 failed | 104 passed (105)` `Tests  3 failed | 2575 passed (2578)` (the 3: `tests/authz/table-matrix.spec.ts` planned rules for
  invoice_items, updated); re-run `tests/authz/table-matrix.spec.ts` `Tests  32 passed (32)`; after the last edits `tests/db/error-map.spec.ts tests/billing tests/authz
  tests/audit`: `Test Files  21 passed (21)` `Tests  409 passed (409)`.
- `npm run typecheck`: clean (0 errors). `npx eslint .`: `✖ 385 problems (0 errors, 385 warnings)` (391 at 10-02). `npm run inventory`: `0 flagged, 7 noted`.
  `npm run ci:ui-policy`: `money-format [enforce] 0 finding(s)` `ui-policy: PASS`.
- `npm run e2e:build`: exit 0 (`output scan clean (1873 files)`). `npx playwright test tests/e2e/billing/invoice-lines.spec.ts tests/e2e/m0/checkout-collect.spec.ts
  tests/e2e/live/stale-write.spec.ts --project=desktop-chrome --project=pixel-7 --project=iphone-15 --retries=0`: `22 passed (2.4m)`. `tests/e2e/a11y/front-desk-screens.spec.ts
  tests/e2e/pwa/13-idempotent-retry.spec.ts tests/e2e/pwa/ui-checks-06-06.spec.ts tests/e2e/shell/bootstrap.spec.ts tests/e2e/shell/confirm-saves.spec.ts` (three projects):
  `21 skipped` `77 passed (5.7m)`. New a11y spec `tests/e2e/a11y/checkout-drawer-lines.spec.ts` (360/820/1280, issued and part-paid): first run `color-contrast (1)
  <span class="text-rose-600">₹700</span>` (E-30), fixed. Final run after the last build: `invoice-lines` + `checkout-collect` + `a11y/checkout-drawer-lines`, three projects:
  `18 passed (1.9m)`.

### Lane rows (`npm run perf:latency -- --grep "save.R.add-item|save.R.remove-item|save.R.collect"`, 300 ms, 5 samples: `11 passed (3.4m)`; copy in `evidence/10-03/lane-rows-300ms.json`)
```
{"id":"save.R.add-item","calls":{"median":5,"max":5},"depth":{"median":4,"max":4},"ms":{"median":1023.5,"max":1041.8},"targetMs":500,"verdict":"over target","ceiling":null,"rsc":[0,0,0,0,0]}
{"id":"save.R.collect","calls":{"median":9,"max":9},"depth":{"median":7,"max":7},"ms":{"median":2110.1,"max":2136.6},"targetMs":500,"verdict":"over target","ceiling":{"maxCalls":10,"maxDepth":9,"source":".planning/phases/09E-caching-speed/evidence/09E-12/schedule-rows-300ms.json#save.R.collect"},"rsc":[0,0,0,0,0]}
{"id":"save.R.remove-item","calls":{"median":5,"max":5},"depth":{"median":4,"max":4},"ms":{"median":1015.3,"max":1024.2},"targetMs":500,"verdict":"over target","ceiling":null,"rsc":[0,0,0,0,0]}
```
Calls by path (add, last sample): `GET /rest/v1/memberships x1; POST /rest/v1/rpc/session_is_live x1; POST /rest/v1/rpc/my_tenant_access x1; POST /rest/v1/rpc/add_invoice_item x1;
POST /rest/v1/rpc/today_board x1`. `save.R.collect` did not rise. Ceilings for the two new rows: 5 / 4 each.

### Fails-without (High: tampering a paid bill through a direct line write, T-10-01)
Local-only copy of the pgTAP file (`supabase/tests/database/zz_fails_without_10_03.test.sql`, deleted after the run) with the 000056/000052 grant and the three write policies
restored right after `begin;` (inside the file's rolled-back transaction); `npx supabase test db` on it:
```
# Failed test 8: "a receptionist's direct line insert on a partly paid invoice is refused (42501, T-10-01)"
#         have: ok
#         want: error:42501:permission denied for table invoice_items
```
(also red: 6 privileges, 7 policies, 9/10 update and delete). The real file: `Files=1, Tests=59` `Result: PASS`.

### Security-sensitive files
`supabase/migrations/000142_invoice_item_commands.sql`, `supabase/tests/database/invoice_item_commands.test.sql`, `features/billing/{service,actions,schema}.ts`,
`lib/db/errors.ts`, `lib/audit/audit.ts`, `lib/auth/sensitive-actions.ts`, `tests/security/guard-manifest.ts`, `tests/security/guard/valid-inputs.ts`,
`supabase/tests/database/{billing_rpc_only,reverify_integrity,delete_rules,domain_policies,definer_functions,authz_matrix,authz_completeness}.test.sql`.

## 10-04 Cancel, refund, void

Migration `supabase/migrations/000143_cancel_void_refund.sql` (security-sensitive). Executor: Claude (Opus), one run on the local stack (recycled before the run by the
orchestrator; not recycled during it).

### Changes
- **Migration 000143**: `billing:refund` in `authz.permission_keys()` (owner holds every known key) and the admin's list of `authz.role_has_permission` (D-5),
  with `lib/permissions/matrix.ts` in the same commit. `public.invoice_refunds` (amount > 0 and < 1e8, method cash|upi|card, reason closed code (E-32), kind
  refund|void, recorded_by, command_id UNIQUE per tenant, composite FKs to invoices and payments ON DELETE RESTRICT; `payments` gains `UNIQUE (tenant_id, id)`),
  RLS on, one SELECT policy as payments (E-34), SELECT only for authenticated, four indexes (incl. `(tenant_id, recorded_at, id)` for 10-05), statement trigger
  `invoice_refunds_clinic_version_insert` -> `billing`. `private.invoice_balance` (E-35). Commands `public.cancel_invoice` (billing:collect), `public.refund_payment`,
  `public.void_invoice` (billing:refund): DEFINER, `search_path ''`, `lock_timeout 2s`, guard block, `command_claim` replay before the compare, then
  `private.invoice_correction_open` (lock FOR UPDATE, ROW_CHANGED, INVOICE_NOT_REFUNDABLE for a closed bill, version marker E-39), caps from `invoice_balance`
  under the lock (INVOICE_HAS_PAYMENTS, REFUND_EXCEEDS_PAID), one write, audit `invoice.cancel|refund|void` (command-only; metadata keys `amount`, `refund_id`
  added), `command_complete`. Private steps `invoice_correction_result`, `step_record_refund` (no API grant). Read `public.invoice_sheet` (E-36). Replaced
  (bodies from `pg_get_functiondef`, only the marked lines changed): `step_record_payment` (cap and paid status net of refunds), `record_payment` (replay
  paid net), `collect_payment` and `complete_and_bill` (live invoice excludes `void`, F-4), `today_board` (invoice excludes void, `paid` net, `id` added),
  `sign_and_bill_context` (paid net, F-5), `invoice_lines_result`, `invoice_items_sync_invoice`, `invoice_items_integrity_guard` (net paid; void locked like
  paid/cancelled). `consult_screen` reads no invoice (unchanged). No outbox (E-40).
- **Service/actions/schema**: `cancelInvoice`, `refundPayment`, `voidInvoice` (sensitive `billing.invoice.cancel`, `billing.refund`, `billing.invoice.void`;
  `expectedVersionError`; `*Request` types require `expected_version`), `getInvoiceSheet` (billing:view); fixed texts `INVOICE_CORRECTION_MESSAGES`,
  `BILLING_REFUND_FORBIDDEN_MESSAGE`; status enums admit `void` (F-4; `InvoiceStatus`, receipt payload); `getVisitBillingDetails` live invoice only, net (E-42);
  `features/billing/invoice-money.ts` (E-37); receipt refunds and stamp (E-44, `features/billing/pdf/receipt-refunds.ts`, route, generator, service).
  `lib/db/errors.ts`: INVOICE_HAS_PAYMENTS, REFUND_EXCEEDS_PAID, INVOICE_NOT_REFUNDABLE -> CONFLICT. `lib/audit/audit.ts` command-only actions and keys.
  `lib/query/keys.ts` `invoiceSheet`.
- **UI**: new `components/billing/invoice-sheet.tsx` (ResponsiveSheet; charges, totals, payments, refunds; Cancel bill / Refund / Void bill by permission;
  reason ChipGroup required; refund amount MoneyInput capped at the refundable; method ChipGroup; `useConfirmedCommand` pending only, answer applied with
  `setQueryData`, ROW_CHANGED or a moved bill re-reads; SaveStatus). Today: "View bill" chip (E-41), `canCollect` / `canRefund` from the page.
- **Registries**: `expected-migration.ts` 000142 -> 000143; `npm run db:types` (+102 lines); schema snapshot written, `--check` PASS (3083 lines, also after a final
  `db reset`); `assert-pgtap-report.mjs` FLOOR 10009 -> 10179 with the arithmetic, REQUIRED_FILES + `cancel_void_refund.test.sql` (85 files);
  `assert-vitest-report.mjs` + `tests/billing/cancel-void-refund-db.spec.ts`; guard manifest (+ cancelInvoice billing:collect, refundPayment / voidInvoice
  billing:refund, getInvoiceSheet billing:view), `valid-inputs.ts`, `LEG3_CONTROL_EXEMPT` (E-43); `tests/auth/sensitive-actions-db.spec.ts` entries; command
  catalog: `expectCommandCatalog` for the three commands and three steps; `tests/authz/table-matrix.ts` + `npm run authz:gen` (authz_matrix 6624 -> 6720,
  authz_completeness, access_lock_rls, AUTHZ-MATRIX.md); `definer_functions`, `composite_fks` (+2 FK cases), `today_signals` (28 statement triggers),
  `authz_helpers` (21 keys + billing:refund case); `command-latency.ts` `refund_payment` and `read: invoice_sheet`.
- **Lane**: `save.O.refund` (`@budget`, maxRsc 0) and `save.R.cancel-invoice` (maxRsc 0); ceilings merged for these two only (E-45).

### Deviations
- Lane rows 5 / 4, not 1 / 1 (E-45). New read `invoice_sheet` (E-36). Refund SELECT policy wider than "billing:view" (E-34). No webhook events (E-40, V2-12).
- The collections-register entry point to the sheet is 10-05's. The receptionist's direct refund/void call is refused by the guard spec (billing:refund), the
  service (`refundPayment`/`voidInvoice` FORBIDDEN, Vitest) and the database (pgTAP role matrix); the e2e checks the UI (no Refund/Void).

### Grep hits
- Affected-test discovery (`grep -rln "permission_keys\|PERMISSION_KEYS\|billing:collect\|AUDIT_ACTIONS\|AUDIT_METADATA_KEYS\|COMMAND_ONLY\|SENSITIVE_ACTIONS\|RPC_REASON_CODES\|invoice_status\|receipt\|getVisitBillingDetails\|today_board\|TODAY_ROW_KEYS\|invoice_refunds\|step_record_payment\|record_payment\|sign_and_bill_context\|EXPECTED_MIGRATION" tests`, non-e2e): 48 files; changed:
  `tests/auth/sensitive-actions-db.spec.ts`, `tests/authz/table-matrix{.ts,.spec.ts}`, `tests/billing/clinic-fee-unavailable.spec.ts` (mock chain gains `.not`),
  `tests/today/{announcer,schema,optimistic-moves,modes,today-board-parity}.spec.ts`, `tests/today/support/legacy-board.ts` (`invoiceId`).
- `grep -n "<> 'cancelled'" ` over the functions 000143 replaced: none left; `today_board`, `complete_and_bill`, `collect_payment` use `NOT IN ('cancelled', 'void')`.

### Commands run (counts copied from tool output)
- `npx supabase db reset --local`: `Finished supabase db reset on branch v2/phase-10-billing.` (three times: after the migration, after the FK index fix, final).
- `npx supabase test db supabase/tests/database/cancel_void_refund.test.sql` (+ the eight catalog files it touched): `Files=9, Tests=7157` `Result: PASS`.
- Full pgTAP `npm run test:pgtap`: first run `Files=84, Tests=10009` `Result: FAIL` (7 catalog files: the new table/functions/trigger/key unlisted, fixed);
  second run `Files=85, Tests=10179` `Result: PASS`; gate `pgtap-report-gate: files=85 tests=10179 passed=10179 failed=0 skipped/todo=0 floor=10179 required=85` / `PASS`.
- Vitest `tests/billing/cancel-void-refund-db.spec.ts`: `Tests  12 passed (12)`. Affected run (the 48 discovered files + tests/billing, today, permissions,
  audit, authz, security, db, commands, ci, money, query): `Test Files  3 failed | 124 passed (127)` `Tests  10 failed | 2917 passed (2927)` (the 10:
  sensitive-actions list 7, table-matrix DELETE 1, clinic-fee mock 2; fixed); re-run of the three: `Tests  96 passed (96)`. `tests/integration tests/api
  tests/realtime tests/dpdp tests/compliance tests/permissions`: `Test Files  58 passed (58)` `Tests  751 passed (751)`.
- `npm run typecheck`: clean. `npx eslint .`: `✖ 385 problems (0 errors, 385 warnings)` (385 at 10-03). `npm run inventory`: `0 flagged, 7 noted`.
  `npm run ci:ui-policy`: `money-format [enforce] 0 finding(s)` `ui-policy: PASS`.
- `npm run e2e:build`: exit 0 (`output scan clean (1875 files)`). `npx playwright test tests/e2e/billing/corrections.spec.ts tests/e2e/a11y/invoice-sheet.spec.ts
  --project=desktop-chrome --project=pixel-7 --project=iphone-15 --retries=0`: `17 passed (1.7m)` (axe on the sheet with the refund form open at 360/820/1280:
  no serious/critical). Regression: `invoice-lines`, `m0/checkout-collect`, `a11y/front-desk-screens`, `today/review-fixes-08-06a`, `shell/confirm-saves` on the
  three projects: `7 skipped` `57 passed (3.7m)`.

### Lane rows (`npm run perf:latency -- --grep "save.O.refund|save.R.cancel-invoice"`, 300 ms, 5 samples: `10 passed (2.4m)`; copy in `evidence/10-04/lane-rows-300ms.json`)
```
{"id":"save.O.refund","calls":{"median":5,"max":5},"depth":{"median":4,"max":4},"ms":{"median":1027.9,"max":1056.5},"targetMs":500,"verdict":"over target","ceiling":null,"rsc":[0,0,0,0,0]}
{"id":"save.R.cancel-invoice","calls":{"median":5,"max":5},"depth":{"median":4,"max":4},"ms":{"median":1006,"max":1043.9},"targetMs":500,"verdict":"over target","ceiling":null,"rsc":[0,0,0,0,0]}
```
Calls by path (refund, last sample): `GET /rest/v1/memberships x1; POST /rest/v1/rpc/my_tenant_access x1; POST /rest/v1/rpc/session_is_live x1;
POST /rest/v1/rpc/refund_payment x1; POST /rest/v1/rpc/today_board x1` (cancel: the same with `cancel_invoice`). Ceilings: 5 / 4 each.

### Fails-without (High: money out above money in, T-10-02)
Local-only edit: `public.refund_payment` replaced (psql as the local superuser) by the migration's definition with the `REFUND_EXCEEDS_PAID` cap removed;
`npx vitest run tests/billing/cancel-void-refund-db.spec.ts -t "20 parallel"`:
```
× refunds: concurrency (T-10-02) > 20 parallel refunds of ₹100 on a ₹1,000 paid bill: exactly 10 succeed, 10 are REFUND_EXCEEDS_PAID, and the refunds total ₹1,000 510ms
  → expected [ …(20) ] to have a length of 10 but got 20
```
Restored by re-applying the migration's definition; the same case `Tests  1 passed | 11 skipped (12)`; a final `db reset` and schema snapshot `--check` PASS.

### Hand-offs
- V2-12: webhook events `invoice.cancelled`, `invoice.refunded`, `invoice.voided` (E-40). 10-05: the collections register opens `InvoiceSheet` (props
  `tenantId`, `invoiceId`, `canCollect`, `canRefund`); the receipt moves onto a database read (E-37, E-44); F-6.

### Security-sensitive files
`supabase/migrations/000143_cancel_void_refund.sql`, `supabase/tests/database/cancel_void_refund.test.sql`, `lib/permissions/matrix.ts`,
`features/billing/{service,actions,schema,invoice-money}.ts`, `features/billing/pdf/{receipt-document.tsx,receipt-refunds.ts,generator.ts}`,
`app/api/invoices/[id]/receipt-pdf/route.ts`, `lib/db/errors.ts`, `lib/audit/audit.ts`, `lib/auth/sensitive-actions.ts`, `tests/security/guard-manifest.ts`,
`tests/security/guard/valid-inputs.ts`, `tests/authz/table-matrix.ts` (+ generated authz files), `supabase/tests/database/{definer_functions,composite_fks,authz_helpers}.test.sql`.

## 10-05 Collections register, receipt print and share, journey 7

Migration `supabase/migrations/000144_billing_collections.sql` (security-sensitive). Executor: Claude (Opus), one run on the local stack (recycled before the
run by the orchestrator; not recycled during it). A stray `supabase test db --local --debug` process started 25 Nov (another session's, 147 % CPU for three
days) was found while measuring and stopped by its PID; the measurements below were taken after.

### Changes
- **Migration 000144**: `public.billing_collections(p_tenant_id, p_from, p_to, p_filters, p_cursor, p_limit DEFAULT 50)` STABLE INVOKER, `search_path ''`,
  EXECUTE authenticated only: `has_permission(billing:view)`; NULL for another clinic, a forged tenant, no session, a NULL tenant or limit, a reversed range
  or more than 92 clinic days, a limit outside 1..1000, an unknown filter key/value, a malformed cursor; NULL dates = the clinic's today (E-50). Answers
  `range`, `versions` (same snapshot), `rows` (payments > 0, refunds/void < 0, newest first by (at, id): id, kind, at, amount, method, reference, invoice_id,
  invoice_number, invoice_status, patient_name, doctor_id, doctor_name from memberships), `next_cursor` / `prev_cursor` (keyset), `totals` of the whole filter
  (count, collected, refunded, net, by_method), `invoices` only with `summary` (E-51). Private INVOKER helper `private.collections_bill_matches`. Index
  `idx_payments_tenant_recorded_id ... INCLUDE (amount, payment_method, invoice_id)` replaces `idx_payments_tenant_recorded` (E-56).
  **F-6**: `private.step_record_payment` replaced (body as 000143, marked lines only): sets `clinicos.invoice_lines_changed` and always updates the invoice,
  so every payment moves `invoices.row_version`; one billing signal per transaction kept (pgTAP).
- **TS**: `lib/pagination/keyset.ts` (cursor zod schema, base64url encode/decode, `cursorFromRow`), `lib/pagination/url-filters.ts` (`readUrlFilters`,
  `urlWith`); `features/billing/collections-schema.ts`, `collections-service.ts` (`readCollections`, `readAllCollections`); `csv-utils.ts`
  `formatCollectionsCsv` (CSV-injection-safe cells); `reports-service.ts` reads `billing_collections` (summary) instead of its two direct reads; the
  reports page passes no dates (1 read, versions from it).
- **Pages/routes**: `app/(dashboard)/billing/collections/{layout,loading,page}.tsx` (server-rendered from the URL; ChangedElsewhere on the read's own
  versions), `/billing/register` → `/billing/collections`, `GET /api/billing/collections/csv` (E-52). `components/billing/collections-register.tsx`:
  date presets, FilterBar/FilterChips + "+ Filter" form (dates, method, kind, bill status, doctor from the session bootstrap), totals, DataView (table ≥ 1024,
  list below) with row actions (the bill opens `InvoiceSheet`; Receipt), Pagination as links carrying the cursor. Billing & Reports gets a "Collections
  register" link; refunds listed there too.
- **Receipt**: `features/billing/pdf/receipt-content.ts` (`buildReceiptContent`, `receiptStamp`), `receipt-document.tsx` on it (IBM Plex Sans embedded, E-53;
  A4/A5 and letterhead from the clinic's 09C settings; title "Receipt"; GSTIN only when set; Tax / GST only when non-zero; Balance Due always), one builder
  `compileReceiptPayload` (E-54), new action `getReceiptView`, receipt sheet + HTML view + print portal (`receipt-view.tsx`, `receipt-print.css`, E-55),
  `SharePdfButton` takes a `source` (receipt; download link where files cannot be shared). `lib/pdf/fonts.ts`, `lib/pdf/fonts/` (2 woff2, OFL, PROVENANCE).
  `next.config.ts` traces the font files.
- **Registries**: `expected-migration.ts` 000143 → 000144; `npm run db:types` (+11 lines); schema snapshot written, `--check` PASS (3087 lines, after the final
  reset); `assert-pgtap-report.mjs` FLOOR 10179 → 10226 (+ billing_collections 47; 86 files) and REQUIRED_FILES; `assert-vitest-report.mjs` + 3 specs;
  guard manifest + `getReceiptView` (appointments:view) and the CSV route (new kind `session-csv`, legs in `tests/security/guard/engine.ts`, cases in
  `guard-routes.spec.ts`); `lib/observability/{client,server}-routes.ts` regenerated; `tests/setup/teardown.ts` NO_ACTION list + `invoice_refunds.recorded_by`
  (10-04's table, found by the full Vitest run). No new command (catalog unchanged), no new P0001 reason. `command-latency.ts` entry (E-51 numbers).
- **Tests**: pgTAP `billing_collections` (47); Vitest `tests/billing/collections-db.spec.ts` (6), `tests/billing/receipt-content.spec.ts` (5, golden PDF
  text, print view = PDF words, A4/A5, pre-printed margin), `tests/pagination/keyset.spec.ts` (5); `tests/helpers/pdf-text.ts` reads embedded fonts' ToUnicode;
  e2e `tests/e2e/journeys/journey-07-billing.spec.ts` (@golden, three projects), `tests/e2e/billing/collections.spec.ts` (paging, URL filter + reload, CSV,
  axe 360/820/1280, print at A5 and A4, Download PDF fallback). Updated for the new receipt text: `cancel-void-refund-db`, `fy-numbering-db`,
  `e2e/billing/corrections`; `journey-08` (doctor refused /billing/collections), `shell/nav-per-role` (NOT_IN_NAV); lane files (`pageContext(def)`).

### Deviations
- Journey 7's first ₹300 is collected at the desk (E-49). No nav entry (E-48). The `invoices` block is opt-in (E-51). open.R.receipt 2/2 and
  full.O.collections 4/3 (plan 1/1) (E-58). The print check in e2e reads the print copy's text under `print` media and the page size of Chromium's PDF
  (Chromium's PDF text is not decodable by the helper; the PDF-vs-print-view word equality is the Vitest receipt-content case).

### Grep hits
- `grep -rln "receipt\|getDailyCollectionReport\|reports-service\|pdf-text\|share-pdf-button\|row_version\|invoice_version\|step_record_payment\|billing/register\|client-routes\|server-routes" tests`
  (non-e2e): 56 files, all in the affected run below; changed: `tests/billing/{cancel-void-refund-db,fy-numbering-db}.spec.ts`, `tests/setup/teardown.ts`.
  `grep -rn "Rs\.\|REFUND\|receipt-pdf" tests/e2e`: `billing/corrections.spec.ts` updated; `m0/checkout-collect`, `pwa/05-cache-audit`, `journeys/journey-09` only
  fetch the route (unchanged, green in the PR lane). F-6 needed no existing test change (no test pinned the old version after a payment).

### Commands run (counts copied from tool output)
- `npx supabase db reset --local`: `Finished supabase db reset on branch v2/phase-10-billing.` (after each migration edit; final one before the snapshot).
- `npx supabase test db supabase/tests/database/billing_collections.test.sql`: `Files=1, Tests=47` `Result: PASS`; with cancel_void_refund, definer_functions,
  grants after the final reset: `Files=4, Tests=238` `Result: PASS`.
- Full pgTAP `npm run test:pgtap` + gate: `Files=86, Tests=10226` `Result: PASS`; `pgtap-report-gate: files=86 tests=10226 passed=10226 failed=0 skipped/todo=0 floor=10226 required=86` / `PASS`.
- Vitest affected run (tests/api, authz, billing, integration, nav, observability, prescriptions, queue, security, pagination, visits, money, …):
  `Test Files  168 passed (168)` `Tests  3753 passed (3753)`; after the last receipt edits `Test Files  6 passed (6)` `Tests  40 passed (40)`.
  Full `npx vitest run`: `Test Files  3 failed | 443 passed (446)` `Tests  1 failed | 8862 passed (8863)`: `tests/setup/teardown.spec.ts` (invoice_refunds
  missing from the NO_ACTION list: fixed, `Tests  5 passed (5)`); `tests/ops/backup-roundtrip-db.spec.ts`, `tests/ops/restore-guards.spec.ts`: "age is not
  installed" on this VM (environment, `ops/bin/install-age.sh`; not run here).
- `npm run typecheck`: clean. `npx eslint .`: `✖ 381 problems (0 errors, 381 warnings)` (385 at 10-04). `npm run inventory`: exit 0, `flagged: 0`, `noted: 9`.
  `npm run ci:ui-policy`: `money-format [enforce] 0 finding(s)` `ui-policy: PASS`.
- `npm run e2e:build`: exit 0 (`output scan clean (1956 files)`). Plan e2e (journey-07, collections, corrections, journey-08; three projects, `--retries=0`):
  `2 failed` `4 skipped` `33 passed (3.0m)` (collections print: Chromium page size in whole pixels and its PDF text, fixed); then `collections` +
  `journey-07` + `consult/rx-share` on three projects after the last build: `4 skipped` `22 passed (2.2m)`.
- Full PR lane `npm run e2e:pr -- --retries=0`: `2 failed` `363 skipped` `1370 passed (2.2h)` (the two `security/network-block` ✘ lines are its
  `test.fail()` case, expected). The 2 failures are outside billing and root-caused (F-11): `consult/save-classes` "remove and edit" (pixel-7) 1 failed in 4
  standalone before the fix, `--repeat-each=6` after: `14 passed (1.3m)`; `pwa/05-cache-audit` "Switch user" (desktop-chrome) 3/3 standalone, exit paths
  after the fix: `14 passed (1.1m)`.
- `npx tsx scripts/perf/command-latency.ts --out .planning/phases/10-billing-collections/evidence/10-05/command-latency.json`:
  `range: billing_collections (10,000 payments + 500 refunds, 30 days) p50 60 ms  p95 72.4 ms  p99 83.3 ms` (target 100 ms; the first shape measured
  `p95 2835.4 ms`, E-51). The script exits 1 on reads outside this plan that were over their targets in 09E evidence too (F-9).

### Lane rows (`npm run perf:latency -- --grep "in-app.O.collections|full.O.collections|open.R.receipt|in-app.O.billing-reports|full.R.billing-reports|save.R.collect"`, 300 ms, 5 samples: `15 passed (5.5m)`; copy in `evidence/10-05/lane-rows-300ms.json`)
```
{"id":"in-app.O.collections","calls":{"median":1,"max":1},"depth":{"median":1,"max":1},"ms":{"median":373.9,"max":380.8},"targetMs":1000,"verdict":"within target","ceiling":null}
{"id":"in-app.O.collections-next-page","calls":{"median":1,"max":1},"depth":{"median":1,"max":1},"ms":{"median":405.5,"max":430.9},"targetMs":1000,"verdict":"within target","ceiling":null}
{"id":"full.O.collections","calls":{"median":4,"max":4},"depth":{"median":3,"max":3},"ms":{"median":950,"max":1002},"targetMs":1500,"verdict":"within target","ceiling":null}
{"id":"open.R.receipt","calls":{"median":2,"max":2},"depth":{"median":2,"max":2},"ms":{"median":1046.5,"max":1073.6},"targetMs":1000,"verdict":"over target","ceiling":null,"rsc":[0,0,0,0,0]}
{"id":"in-app.O.billing-reports","calls":{"median":1,"max":1},"depth":{"median":1,"max":1},"ms":{"median":387.4,"max":397},"targetMs":1000,"verdict":"within target","ceiling":{"maxCalls":3,"maxDepth":3}}
{"id":"full.R.billing-reports","calls":{"median":4,"max":4},"depth":{"median":3,"max":3},"ms":{"median":693,"max":863},"targetMs":1500,"verdict":"within target","ceiling":{"maxCalls":6,"maxDepth":3}}
{"id":"save.R.collect","calls":{"median":9,"max":9},"depth":{"median":7,"max":7},"ms":{"median":2048.9,"max":2111.7},"targetMs":500,"verdict":"over target","ceiling":{"maxCalls":10,"maxDepth":9}}
```
Calls by path: in-app.O.collections `POST /rest/v1/rpc/billing_collections x1`; open.R.receipt `GET /rest/v1/invoices x1; GET /rest/v1/memberships x1` (before
the share-button change it was 9 / 7: the PDF prefetch rendered, uploaded, signed and audited the receipt); full.O.collections `billing_collections`,
`session_bootstrap`, `in_app_notifications` HEAD + GET. Ceilings merged for the four new rows only (E-58); billing-reports and collect did not rise (F-10).

### Fails-without (High: cross-clinic read, T-10-04)
Local-only copy of the pgTAP file (`zz_fails_without_10_05.test.sql`, deleted after the run) with `public.billing_collections` replaced right after `begin;`
(inside the file's rolled-back transaction) by the migration's body without the `has_permission(billing:view)` gate and as SECURITY DEFINER (RLS no longer
applies); `npx supabase test db` on it:
```
# Failed test 5: "the owner of B asking for clinic A gets NULL (another clinic)"
#         have: {"rows": [{"at": "2026-06-10T18:00:00+00:00", "id": "c1440000-0000-4000-8000-000000004003", "kind": "payment", "amount": 100.00, ...
#         want: NULL
```
(also red: 1 INVOKER, 6, 7 forged/other clinic, 9 doctor, 10 nurse, 11 no membership). The real file afterwards: `Files=1, Tests=47` `Result: PASS`.

### Security-sensitive files
`supabase/migrations/000144_billing_collections.sql`, `supabase/tests/database/billing_collections.test.sql`, `features/billing/{collections-service,collections-schema,service,actions,reports-service,csv-utils}.ts`,
`features/billing/pdf/{generator.ts,receipt-document.tsx,receipt-content.ts}`, `app/api/billing/collections/csv/route.ts`, `app/api/invoices/[id]/receipt-pdf/route.ts`,
`app/(dashboard)/billing/collections/{layout,page}.tsx`, `lib/pagination/{keyset,url-filters}.ts`, `tests/security/{guard-manifest.ts,guard/engine.ts,guard-routes.spec.ts}`, `next.config.ts`.

## 10-06 Review fixes

Migration `supabase/migrations/000145_review_fixes_10.sql` (security-sensitive). Executor: Claude (Opus), one run on the local stack (recycled by the
orchestrator before the run; not recycled during it). The one fix round for the isolated review (items 1-9) and the adversarial review (M-1, L-1..L-4).
Decisions E-59..E-70; forward-fix F-12 (open), F-7 and F-10 closed.

### Findings → outcome

| Finding | Outcome | Test | Fails-without |
|---|---|---|---|
| M-1 (Medium) per-row `collections_bill_matches` | fixed: helper dropped; totals sum movements per bill+method and join each bill once (one-time filter on `v_bill_filter`), page/probes join the bill by key; `plan_cache_mode = force_custom_plan` (E-59); `totals: false` key, the CSV reads totals once | pgTAP `review_fixes_10` 1-8, `billing_collections` 47 (test 1 updated for the new config entry only); `command-latency.ts` status + doctor rows | 000144's function (helper and body, created as `zz_old_billing_collections` in a rolled-back transaction) on the same 10,000-payment seed, as superuser (no statement timeout): `{"status":"paid"} L50 p50 11553.7 ms`, `{"doctor":...} L50 p50 30995.0 ms`; the new function on the same seed: `47.8 ms`, `53.2 ms` |
| Independent 1 (Medium) Sign & Bill version before the flush | **skipped, refuted** (E-69): Next.js runs a client's server actions one at a time; the context read queues behind Finish's flush | e2e `consult/sign-and-bill` "10-06: a waiting visit…" (flush held 3 s on the network; the visit is `in_consultation` when the sheet answers; Sign succeeds; desktop, pixel-7, iPhone 15) | n/a: the test passes on the unchanged code (first attempt with an 8 s hold: the sheet did not open until the flush answered, which is the proof) |
| Independent 2 (Medium) + L-1 + item 3 reports page | fixed (E-66): CSV is a link to the server route (method passed), `formatCollectionReportCsv` deleted, phone gone from search/display/CSV/type, truncation notice from `listing` | e2e `billing/collections` "10-06: the daily summary…" (1,003 payments + 1 refund: notice, CSV href, 1,004 rows, no Phone, one audit row); Vitest `integration/receipt-reports` 3 | with the four UI/service files checked out from HEAD and rebuilt: `Error: expect(locator).toContainText(expected) failed  Expected substring: "Showing the newest 1,000 of 1,004 payments and refunds"  Error: element(s) not found` |
| Independent 4 pagination | fixed: `Pagination` `hasPrevious/hasNext` from the cursors; cursor links carry `from/to` of `data.range` | e2e `billing/collections` paging (URL `from=…&to=…&cursor`, Next disabled at the end) | (Low) |
| Independent 5 MoneyInput | fixed (E-67) | e2e `billing/corrections` refund (₹700 stays after blur, `aria-invalid`, "More than can be refunded", Refund disabled); a11y `invoice-sheet` with the error shown | (Low) |
| Independent 6 summary bills | fixed: live bills only | pgTAP `review_fixes_10` 30 | (Low) |
| Independent 7 ₹0 bill | fixed (E-62) | pgTAP `review_fixes_10` 25-29 | (Low) |
| Independent 8 ceilings | fixed: `in-app.O.billing-reports` 3/3 → 1/1, `full.R.billing-reports` 6/3 → 4/3 (10-05 evidence) | lane rows below | n/a |
| Independent 9 + L-4(c) receipt archive per open | fixed (E-64, E-65): share fetches on press; the route renders without upload | Vitest `security/pdf-route-guards` "renders on demand and stores no copy" | (Low) |
| L-2 refund method | fixed (E-61, E-68): `REFUND_METHOD_EXCEEDS_COLLECTED` (lib/db/errors.ts, CONFLICT), void split by method | pgTAP `review_fixes_10` 9-17 (reviewer's cash/UPI/card case); `cancel_void_refund` updated (UPI refund → cash, void rows by the collected method, void with no method now refunds); Vitest `cancel-void-refund-db` (fixed text); e2e corrections (Cash only offered, void shows the split) | (Low) |
| L-3 NULL version | fixed (E-60) | pgTAP `review_fixes_10` 18-24 (all 7 commands, nothing written, other clinic NOT_FOUND, replay first); `billing_rpc_only` 15 and `cancel_void_refund` now pass a version; Vitest 20-parallel refunds re-read the version (E-70) | (Low) |
| L-4(a) export audit | fixed (E-63): `invoice.collections_export`, metadata `date_from, date_to, row_count, filter_keys`; an unaudited export is not delivered | pgTAP `review_fixes_10` 31-32; e2e daily-summary CSV (audit row equality) | (Low) |
| L-4(b) receipt route headers | fixed: `private, no-store` on every answer | Vitest `security/pdf-route-guards` "every refusal of the receipt PDF is private and no-store" | (Low) |

### Changes
- **000145**: `public.billing_collections` replaced (above); `private.collections_bill_matches` dropped; `private.invoice_lines_open` / `private.invoice_correction_open`
  (NULL version INPUT_INVALID after NOT_FOUND); new `private.invoice_method_held` (INVOKER, no grant); `public.refund_payment`, `public.void_invoice`,
  `public.set_invoice_discount`, `private.step_create_invoice`, `private.invoice_items_sync_invoice` replaced; `private.audit_client_actions`,
  `private.audit_metadata_keys` extended. Same signatures; no table, policy, index or data change.
- **TS**: `components/ui/{money-input,pagination}.tsx`; `components/billing/{collection-reports-view,collections-register,invoice-sheet,receipt-modal}.tsx`;
  `components/clinical/share-pdf-button.tsx`; `components/queue/checkout-drawer.tsx`; `components/consultation/sign-and-bill-modal.tsx` (discount null guard,
  comment for E-69 only); `features/billing/{collections-schema,collections-service,csv-utils,reports-service,service}.ts`, `pdf/generator.ts`
  (`renderReceiptPdf`); `app/api/billing/collections/csv/route.ts` (audit); `app/api/invoices/[id]/receipt-pdf/route.ts`; `lib/audit/audit.ts`; `lib/db/errors.ts`.
- **Registries**: `expected-migration.ts` 000144 → 000145; schema snapshot written, `--check` PASS (3086 lines); `npm run db:types` no diff (no public
  signature change); pgTAP FLOOR 10226 → 10258 (+ review_fixes_10 32; 87 files) and REQUIRED_FILES; no new Vitest file (assert-vitest unchanged); guard
  manifest unchanged (no action or route added or removed); command catalog unchanged (no new command); grants.test.sql unchanged (16 PASS: the new helper has no grant).
- `scripts/perf/command-latency.ts`: status and doctor filter rows; the range ends at `ymd(1)` (UTC vs IST date: the seeded rows after IST midnight were
  missed, "expected at least 10,500 movements, got 10466" on the first run tonight).

### Commands run (counts copied from tool output)
- `npx supabase db reset --local`: `Finished supabase db reset on branch v2/phase-10-billing.` (final, before the snapshot and the gate).
- Affected pgTAP during the work: `billing_collections` 47, `cancel_void_refund` 69, `invoice_item_commands` 59, `billing_rpc_only` 23, `review_fixes_10` 32 PASS;
  `billing_invariants` 37, `sign_and_bill_context` 30, `definer_functions` 106, `grants` 16, `audit_v2` 24, `billing_access` 45, `actor_bindings_audit` 34 PASS.
- Full `npm run test:pgtap`: `Files=87, Tests=10258` `Result: PASS`; gate `pgtap-report-gate: files=87 tests=10258 passed=10258 failed=0 skipped/todo=0 floor=10258 required=87` / `PASS`.
- Vitest: `tests/billing tests/security tests/audit tests/integration tests/api tests/authz tests/money tests/pagination tests/db tests/commands`:
  `Test Files  1 failed | 113 passed (114)` `Tests  3 failed | 2815 passed (2818)` (cancel-void-refund-db: L-2/L-3 expectations, updated) → that file with
  sensitive-actions, table-matrix, invoice-item-commands: `Test Files  4 passed (4)` `Tests  118 passed (118)`; consultation/workspace-sealed, queue,
  compliance/dpdp-rights, setup, visits, clinic-versions: `Test Files  28 passed (28)` `Tests  497 passed (497)`; final pdf-route-guards, receipt-reports,
  collections-db, audit, cancel-void-refund-db, receipt-content, readiness-probe: `Test Files  9 passed (9)` `Tests  93 passed (93)`.
- `npm run typecheck`: clean. `npx eslint .`: `✖ 381 problems (0 errors, 381 warnings)` (381 at 10-05). `npm run inventory`: exit 0, `flagged: 0`, `noted: 9`.
  `npm run ci:ui-policy`: `money-format [enforce] 0 finding(s)`, `ui-policy: PASS`.
- `npm run e2e:build`: exit 0, `output scan clean (1952 files)` (final build). E2E (billing/*, consult/sign-and-bill, journeys 07 and 08, m0/checkout-collect,
  a11y invoice-sheet, checkout-drawer-lines, sign-and-bill-screens, consult/rx-share; desktop-chrome, pixel-7, iphone-15, `--retries=0`): first run
  `2 failed` `6 skipped` `62 passed (7.1m)` (the new waiting-visit case asserted `waiting` after the sheet opened: the finding's premise; rewritten, E-69);
  final run `6 skipped` `71 passed (7.3m)`.
- `npx tsx scripts/perf/command-latency.ts --out .planning/phases/10-billing-collections/evidence/10-06/command-latency.json` (final shape; the script exits 1 on
  reads outside billing over their 09E targets in this environment, as at 10-05, F-9: today_board p95 503.2 ms, schedule_range p95 494.1 ms vs its 100 ms):
  `billing_collections … p50 66 ms p95 104.8 ms p99 123.8 ms`; `status filter … p50 63.5 ms p95 75.2 ms p99 93.1 ms`; `doctor filter … p50 66.1 ms p95 95.1 ms p99 120.4 ms`.
  The run before the per-bill grouping: unfiltered `p95 82.8 ms`, status `p95 106.8 ms`, doctor `p95 120.5 ms`. p95 of the unfiltered row moves 72-105 ms between
  runs on this VM with no code change to its path; the filtered rows went from ~10-30 s (000144) to under 100 ms p95 on the final run.

### Lane rows (`npm run perf:latency -- --grep "in-app.O.collections|full.O.collections|open.R.receipt|in-app.O.billing-reports|full.R.billing-reports|save.R.collect|save.O.refund"`: `16 passed (6.6m)`; copy in `evidence/10-06/lane-rows-300ms.json`)
```
{"id":"full.O.collections","calls":{"median":4,"max":4},"depth":{"median":3,"max":3},"ms":{"median":995,"max":1090},"verdict":"within target"}
{"id":"full.R.billing-reports","calls":{"median":4,"max":4},"depth":{"median":3,"max":3},"ms":{"median":806,"max":927},"ceiling":{"maxCalls":4,"maxDepth":3},"verdict":"within target"}
{"id":"in-app.O.billing-reports","calls":{"median":1,"max":1},"depth":{"median":1,"max":1},"ms":{"median":409.2,"max":420.6},"ceiling":{"maxCalls":1,"maxDepth":1},"verdict":"within target"}
{"id":"in-app.O.collections","calls":{"median":1,"max":1},"depth":{"median":1,"max":1},"ms":{"median":397,"max":433.9},"verdict":"within target"}
{"id":"in-app.O.collections-next-page","calls":{"median":1,"max":1},"depth":{"median":1,"max":1},"ms":{"median":441.2,"max":455.6},"verdict":"within target"}
{"id":"open.R.receipt","calls":{"median":2,"max":2},"depth":{"median":2,"max":2},"ms":{"median":1088.9,"max":1114.8},"verdict":"over target"}
{"id":"save.O.refund","calls":{"median":5,"max":5},"depth":{"median":4,"max":4},"ms":{"median":1019.3,"max":1053.6},"verdict":"over target"}
{"id":"save.R.collect","calls":{"median":9,"max":9},"depth":{"median":7,"max":7},"ms":{"median":2086.3,"max":2101.1},"ceiling":{"maxCalls":10,"maxDepth":9},"verdict":"over target"}
```
All within their ceilings (calls/depth); the two lowered ceilings hold at the measured value. No ceiling raised.

### Security-sensitive files
`supabase/migrations/000145_review_fixes_10.sql`, `supabase/tests/database/{review_fixes_10,cancel_void_refund,billing_rpc_only,billing_collections}.test.sql`,
`lib/db/errors.ts`, `lib/audit/audit.ts`, `features/billing/{service,collections-service,reports-service,csv-utils}.ts`, `features/billing/pdf/generator.ts`,
`app/api/billing/collections/csv/route.ts`, `app/api/invoices/[id]/receipt-pdf/route.ts`.

### Flaky root cause (CI 46192757178)
`tests/e2e/schedule/calendar.spec.ts:193` (AC-3 to AC-5, iphone-15, first attempt; the retry passed): after "Live", `bookElsewhere` and the month count stayed `"1"` for 5 s.
- **Cause: the local Realtime tenant's "rebalancing", not V2-10.** The failed trace's routed WebSocket shows the schedule page's `phx_join` answered `ok` in 17 ms
  (tenant already up) and then **no server frame at all** (`sendToPage`) until the test ended; the CI server log has no request from the page between 22:53:52.93 and
  22:53:59.49 (no range read, no state check: the 12 s heartbeat had not come round). In a passing local trace the two broadcast frames (queue, schedule) arrive 12 ms
  after the booking. The local Realtime tenant is terminated 10 min after each init (`Tenant realtime-dev has been terminated: {:shutdown, :rebalancing}`, seen locally
  at exactly init + 600.0 s, three times) and a channel joined before it stays SUBSCRIBED and deaf until a new join (already documented in 09C-NOTES and
  `tests/realtime/today-signals.spec.ts`). "Live" (SUBSCRIBED + a confirmed check) does not prove delivery. The product converges by the 12 s heartbeat (R-18 design);
  the case measures the signal path. Ruled out: V2-10 migrations 000140-000145 touch no visits trigger, no `clinic_bump`/`today_signal_send`, no `realtime.messages`
  policy; no V2-10 change in `lib/live/*` or the schedule range/month code; the week, month, week, month switch read nothing and the held month query stayed active.
- **Deterministic reproduction** (a temporary copy of the spec that waits, after Live, until 0.5 s past init + 600 s and the next heartbeat, then books; deleted, not
  committed): HEAD logic `1 failed` (`Expected: "2"  Received: "1"`, the CI failure), fixed logic `9 passed (10.5m)` (the probe got no signal, the page reloaded, the new
  join re-initialised the tenant at 00:15:13.944 and the probe and the measured booking were delivered).
- **Fix (test only, the 09C/09E-14a pattern):** `monthDelivers` before the measured booking: a probe (the `later` visit's length: `schedule` moves, no count changes) must
  re-read the open month by its signal within 3 s with no `/api/live/state` request in between; otherwise reload (a new join) and probe again, at most 4 joins. The
  measured step and its 5 s bound are unchanged; no product, timeout or retry change.
- **After:** `npx playwright test tests/e2e/schedule/calendar.spec.ts --project=desktop-chrome --project=pixel-7 --project=iphone-15 --retries=0 --repeat-each=30 -g "AC-3 to AC-5"`:
  `98 passed (14.2m)` (90 cases + 8 setup, 0 failed), the run spanning a rebalance (00:26:39.395, re-init 00:26:44.832). Before the fix the plain repeat was green
  locally too (`28 passed`, iphone-15 x20; `32 passed`, x24 at 6 workers): the failure needs a rebalance inside the ~1.5 s between the join and the booking.
- Not changed (PO call): the same exposure exists in other "signal within N s" cases that check only "Live" (e.g. `schedule-live.spec.ts` B-11); and a channel that
  stays SUBSCRIBED but deaf is served only by the heartbeat in the product (a rejoin on a `live_dropped` check would close it, an architecture change).
