# V2-13c Platform admin & tenant data lifecycle: verification (PR 1)

The results below come from tool output in `evidence/` and the linked CI run. None are hand-typed.

## Gate CI evidence (PR #46, merged)

| Run | Commit | Merge | Source |
|---|---|---|---|
| CI [46631101592](https://github.com/thecliniqai/cliniqai-app/actions/runs/46631101592) | `e42a2b899df016d63e08dc0fd0c778d6292c6a93` (PR head) | `8c0546c0fd11589083dc59df926617fdbc76450c` (PR #46 into `feature/v2`) | `evidence/ci-run.json`, `evidence/ci-pgtap-report.tap` (from `scripts/phase-evidence.mjs --ci-run 46631101592`); GitHub run log |

`scripts/phase-evidence.mjs --ci-run 46631101592` reported:
- CI success at the head commit above: static, security, test, build and e2e all succeeded.
- pgTAP gate PASS: 119 files, 13396 tests, 0 failed.

From the run log:

| Step | Result |
|---|---|
| Vitest "Report gate" | `vitest-report-gate: files=478 tests=9635 passed=9635 failed=0 skipped/todo=0` |
| Playwright PR lane | `1543 passed (1.4h)`; **Retried to pass (flaky): 0** |
| Latency budgets step | `23 passed` |

## Roadmap acceptance (V2-13c, PR 1)

- **Platform-admin TOTP (AUTH-08 platform side):** `tests/e2e/platform/access.spec.ts` (non-admin 404; enrolment of two factors; aal1 device
  asks for a code; 30-minute idle sign-out), `platform_portal.test.sql` (whoami, tracer, server-side idle), `platform_rpcs.test.sql` (actor
  rule for every `platform.*` RPC). Fails-without: `evidence/fails-without-13C-01-aal1.txt`.
- **Portal (SUB-09) incl. Plans & prices (C40, PO-21):** `tests/e2e/platform/{tenant-actions,plans-prices}.spec.ts` on desktop-chrome,
  pixel-7 and iphone-15; `platform_config_rpcs.test.sql` (closed keys, GSTIN checksum, PO-21 guard, a new grace applied without a deploy).
- **Export (SUB-06):** `tests/export/tenant-export-db.spec.ts` (job chain, `unzip -t`, manifests, RLS, bucket, coverage),
  `tests/e2e/billing/export.spec.ts` (re-auth, 15-minute URL), `tenant_export.test.sql`; spike `evidence/export-spike.json` (every step
  < 50 s and < 256 MB). Fails-without: `evidence/fails-without-13C-03-export-reauth.txt`.
- **Archive and purge (SUB-07):** `tenant_archive_purge.test.sql` (rules not approved, backup gate, archive, dry run, typed approval,
  survivors and tombstone, certificate, re-purchase dropped, export expiry), `tests/lifecycle/tenant-purge-db.spec.ts` (signed clinical
  data, discounted bill, both storage layouts, bystander untouched, notice once), `tests/e2e/platform/lifecycle.spec.ts`. Fails-without:
  `evidence/fails-without-13C-04-purge-approval.txt`.
- **Not in PR 1:** SUB-COUPON-06 (Coupons screen, Refund action), waiting for 13b-ii.

## Reviews

Isolated (Opus) and adversarial (Opus) reviews on 817ca2e3; one fix round (000191 and app/test changes); the table is in `13C-NOTES.md`.

## Earlier runs (not gate evidence; recorded for the retry policy)

- **PR #46 (CI 46611092888), test:** `guard-actions` leg 3b `markNoShow` positive control answered NO_SHOW_TOO_EARLY on the first attempt
  (no retry). Root cause: the guard world's no-show visit was seeded at `-20 days + offset`, and the per-row-set offset (20 minutes per
  seed) crossed 20 days once 13c's actions grew the number of row sets. Fixed: the visit is seeded at `-20 days - offset`.
