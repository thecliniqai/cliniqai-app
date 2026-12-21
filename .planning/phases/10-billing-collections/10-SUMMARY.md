# V2-10 Billing and collections: summary

**Outcome:** billing now enforces its rules in the database, not only in the screens:
- An invoice's lines lock once any money is taken. Lines change only through commands that refuse a stale invoice.
- Invoices are numbered per Indian financial year (`INV/2026-27/00001`) from a counter that never has gaps or duplicates.
- Corrections are audited commands: cancel (no money taken), refund (capped by money held), and void (refunds the whole net held).
- Sign & Bill starts at the clinic's own consultation or follow-up fee and refuses a bill on a visit that has moved.
- The collections register, receipt print and Web Share work on a phone, and journey 7 (partial cash, UPI balance, paid, receipt) runs end to end.

Branch `v2/phase-10-billing` (plan said `v2/phase-10-billing-collections`; see E-1), PR #24 into `feature/v2`, merged as `4fb1b33f`. Migrations 000140 to 000145. Evidence, CI run and counts: see `10-VERIFICATION.md`.

## What shipped

| Plan | Migration | Changes |
|---|---|---|
| 10-01 | 000140 | `private.indian_fy`; per-clinic FY counter (`private.invoice_counters`, no client EXECUTE) and `private.next_invoice_number`; invoice CHECKs (money, discount within subtotal); `lib/money` (paise) and the shared `lib/fy` |
| 10-02 | 000141 | `sign_and_bill_context` (INVOKER read: clinic fee, accepted methods, visit version); Sign & Bill starts at the clinic fee, not Rs 500 (09E N-3), and sends the visit version (09E-07) |
| 10-03 | 000142 | Invoice line commands `add`, `update`, `remove` and `set_invoice_discount` with `p_expected_version`; direct writes to `invoice_items` revoked; lines lock after the first payment |
| 10-04 | 000143 | `cancel_invoice`, `refund_payment`, `void_invoice`; `invoice_refunds` table; `billing:refund` permission (owner and admin); `invoice_sheet` read; receipt shows refunds and VOID / CANCELLED stamps |
| 10-05 | 000144 | `billing_collections` (keyset register, 50 rows a page, 92-day range cap); CSV route; receipt print (IBM Plex Sans embedded, letterhead) and Web Share; journey 7 |
| 10-06 | 000145 | Review fixes: per-bill totals instead of a per-row helper; NULL expected version refused; refund method cap; export audit `invoice.collections_export`; receipt rendered on demand; a bill at Rs 0 is `paid` (E-62) |

Statuses are `issued`, `paid`, `cancelled` and `void` (D-2). Patient bills carry no GST (D-9).

## Decisions for the PO

- **E-21, E-31, E-46 (lane rows):** the latency ceilings for Sign & Bill open and save, the sensitive-action lookups on add/remove item, and refund and cancel were accepted at the measured values, not the plan's 1 and 1 or 2 and 2. The extra calls are the existing sensitive-action checks and Today's own signal re-read, required by 09D. None was raised beyond what was measured.
- **E-48 (no menu entry for Collections):** the register is reached from a link on Billing & Reports. A nav entry per role is an IA change (§3.2), so it is the PO's call whether the receptionist gets one.
- **E-62 (a Rs 0 bill is `paid`):** narrows 05-11d N-3 ("paid only from record_payment") for the Rs 0 case only. A running total can pass through Rs 0, and a paid bill would otherwise refuse its next line.
- **E-72 (refuted finding):** the independent review's Sign & Bill version race was refuted. Next.js runs one client's server actions in turn, so the read queues behind the flush. An e2e test that holds the flush stays as the guard. No code change.
- **E-74 (process):** a 10-05 executor stopped an old local `supabase test db` process (25 Nov) that was skewing measurements. The coordinator had asked for it to be left alone, but that message arrived after the stop.
- **PO actions `10-P1` to `10-P3`** are in `10-PLAN.md`: a staging migrate and walkthrough, each staging clinic's consultation and follow-up fee in Settings, and a CA check on D-9.

## Open forward-fix items

- **F-8 (low, open):** pdfkit writes an empty ToUnicode entry for the period in the receipt footer, so copying that one character gives nothing. The page still draws it.
- **F-9 (open):** `today_board` and `schedule_range` were over their 09E latency targets in the 10-05 and 10-06 runs. Not caused by 000144. Likely `today_board` calls `private.invoice_balance` per row (E-51). Outside this phase's scope; to check at V2-11.
- **F-12 (low, open):** the server action `getInvoiceReceiptPdfSignedUrl` has no UI caller and still archives a receipt copy through `generateAndArchiveReceiptPdf`. Remove it, or move it to `renderReceiptPdf`, when V2-11 touches receipts.

Closed in this phase: F-1 to F-7, F-10 and F-11 (see 10-NOTES).

## Hand-offs

- **V2-11:** use `lib/pagination/keyset.ts` and the URL-filter helper for every register. The invoice sheet (`InvoiceSheet`, props `tenantId`, `invoiceId`, `canCollect`, `canRefund`) is reachable from the patient profile's billing tab.
- **V2-12:** webhook events `invoice.cancelled`, `invoice.refunded` and `invoice.voided` are not in the closed webhook list (E-40). The API's billing writes use the same commands.
- **V2-13 (DPDP):** the collections CSV is audited (`invoice.collections_export`, E-63), but the audit's retention and the billing retention C28 (6 vs 8 years) are unchanged here.
- **V2-13b:** use `lib/fy` for SaaS invoices (SUB-05).
