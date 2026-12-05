# V2-13c Platform admin & tenant data lifecycle: summary (PR 1)

**Merged:** PR #46 into `feature/v2` at `8c0546c0` (CI 46631101592, 0 retried). Migrations 000187-000191.

## Delivered

- **13C-01** `/platform` in the same app: admin or 404, aal2 + two TOTP factors ("Phone", "Backup"), 30-minute idle (browser and server),
  `noindex`; `/platform/mfa`; clinic list; ESLint `clinicos/no-platform-import`; guard kind `platform`; break-glass runbook and local drill.
- **13C-02** Clinic detail (subscription, owner, counts, events, payments, invoices, overrides, webhook events) with extend trial, comp,
  override grant/revoke, reconcile now, assisted member MFA reset (D-14); Plans & prices (price versions, availability switch, trial/grace,
  plan entitlements, platform settings); Ops (dead letters with replay, RUM, alerts).
- **13C-03** Whole-clinic export: private bucket, resumable job (data parts and 100-file parts, manifests with SHA-256), owner download after
  most-sensitive re-auth through a 15-minute signed URL; expiry after 30 days.
- **13C-04** Archive (T9) and purge (T11/T12) as V2-13 retention rules (`tenant_archive`, `tenant_purge`), on-demand backup requests,
  dry run, typed approval, resumable purge with statutory survivors and a tombstone, deletion certificate and notice; owner deletion
  request with a 7-day cooling-off and withdrawal; `/platform/lifecycle`.
- **13C-06a** One fix round for the isolated and adversarial reviews (all High and Medium fixed).

## Decisions and forward-fix items

`13C-NOTES.md` (E-1..E-25, FF-1..FF-11).

## 13C-05 (follow-up PR, SUB-COUPON-06)

Migration 000195: `platform.coupon_list` / `coupon_detail` (counts only, never a code; detail audited), `platform.refund_payment_once`
(request id, clinic check, recent TOTP step-up enforced in the DB) and the caller-bound `public.platform_*` entries for the 13b-ii coupon
and refund RPCs. Portal: Coupons (list, new campaign incl. UAT with free-until, campaign page with code counts, generate codes shown once
with a CSV download, provider offers, pause/activate/archive, revoke a redemption); on the clinic page "Apply a code" and Refund (amount,
speed, category, reason, authenticator code; the credit note follows the 13b-ii refund job and is listed with the invoices). Tests:
pgTAP `platform_coupon_reads` (19), e2e `platform/coupons` and `platform/refund`. One isolated and one adversarial review, one fix round
(E-23..E-25, FF-8). From the 13b-ii close-out: FF-17 done (owner refund list); FF-18 and FF-20 moved to V2-14 (FF-10, FF-11).

## Not yet done

- PO actions 13C-P1..P5 (`.planning/PO-ACTIONS.md` §13).
