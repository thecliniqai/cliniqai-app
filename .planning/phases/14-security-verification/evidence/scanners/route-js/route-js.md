### Route JS (first load, gzip -9; report-only)

Method: Turbopack manifests (build-manifest.json rootMainFiles ∪ each page_client-reference-manifest.js entryJSFiles), gzip -9 per distinct file, kB = 1024 bytes; not comparable 1:1 with the M0 webpack numbers (app-build-manifest.json page + enclosing layouts). Budgets: `scripts/ci/route-js-budgets.json` (PWA_STRATEGY §3.9; blocking from V2-15).

Framework root (`rootMainFiles`, every route): **129.5 kB** in 6 file(s). Routes over budget: **47** of 49.

| Route | Total (kB gz) | Route-specific (kB gz) | Files | Budget (kB) | Status |
|---|---|---|---|---|---|
| `/` | 375.0 | 245.6 | 29 | 200 | over |
| `/billing/collections` | 385.4 | 255.9 | 31 | 150 | over |
| `/billing/locked` | 244.1 | 114.6 | 18 | 150 | over |
| `/billing/locked/staff` | 189.2 | 59.7 | 13 | 150 | over |
| `/billing/register` | 375.0 | 245.6 | 29 | 150 | over |
| `/billing/reports` | 384.7 | 255.2 | 30 | 150 | over |
| `/clinic/new` | 185.8 | 56.3 | 15 | 150 | over |
| `/consultation/[id]` | 471.0 | 341.5 | 31 | 200 | over |
| `/dev/ui` | 367.3 | 237.8 | 29 | 150 | over |
| `/diag/client-error` | 375.5 | 246.0 | 30 | 150 | over |
| `/forgot-password` | 292.1 | 162.6 | 18 | 150 | over |
| `/join` | 215.1 | 85.6 | 15 | 150 | over |
| `/login` | 296.2 | 166.7 | 19 | 150 | over |
| `/offline` | 138.4 | 9.0 | 10 | 150 | ok |
| `/onboarding/billing` | 253.8 | 124.4 | 20 | 150 | over |
| `/patients` | 381.7 | 252.2 | 30 | 150 | over |
| `/patients/[id]` | 388.9 | 259.5 | 31 | 150 | over |
| `/patients/[id]/billing` | 386.8 | 257.3 | 31 | 150 | over |
| `/patients/[id]/consent` | 394.6 | 265.2 | 31 | 150 | over |
| `/patients/[id]/documents` | 392.4 | 263.0 | 31 | 150 | over |
| `/patients/[id]/visits` | 389.2 | 259.7 | 31 | 150 | over |
| `/platform` | 167.8 | 38.3 | 13 | 150 | over |
| `/platform-signed-out` | 140.6 | 11.1 | 10 | 150 | ok |
| `/platform/coupons` | 207.9 | 78.4 | 17 | 150 | over |
| `/platform/coupons/[id]` | 207.9 | 78.4 | 17 | 150 | over |
| `/platform/lifecycle` | 173.1 | 43.6 | 14 | 150 | over |
| `/platform/mfa` | 170.0 | 40.5 | 13 | 150 | over |
| `/platform/ops` | 202.1 | 72.6 | 17 | 150 | over |
| `/platform/plans` | 208.4 | 79.0 | 17 | 150 | over |
| `/platform/tenants` | 171.3 | 41.8 | 14 | 150 | over |
| `/platform/tenants/[id]` | 210.3 | 80.8 | 18 | 150 | over |
| `/profile` | 386.1 | 256.6 | 30 | 150 | over |
| `/profile/security` | 382.9 | 253.4 | 30 | 150 | over |
| `/r/[token]` | 160.7 | 31.2 | 13 | 150 | over |
| `/referrals` | 386.9 | 257.5 | 30 | 150 | over |
| `/reports/view` | 160.7 | 31.2 | 13 | 150 | over |
| `/reschedule/[token]` | 169.3 | 39.8 | 13 | 150 | over |
| `/schedule` | 391.5 | 262.0 | 31 | 150 | over |
| `/schedule/missed-reminders` | 375.0 | 245.6 | 29 | 150 | over |
| `/settings/ai` | 382.5 | 253.1 | 31 | 150 | over |
| `/settings/clinic` | 391.8 | 262.3 | 31 | 150 | over |
| `/settings/integrations` | 393.3 | 263.8 | 32 | 150 | over |
| `/settings/plan` | 385.6 | 256.1 | 31 | 150 | over |
| `/settings/privacy` | 382.9 | 253.4 | 31 | 150 | over |
| `/settings/schedules` | 382.9 | 253.5 | 31 | 150 | over |
| `/settings/team` | 389.5 | 260.1 | 31 | 150 | over |
| `/signup` | 292.8 | 163.3 | 18 | 150 | over |
| `/today` | 399.7 | 270.2 | 32 | 150 | over |
| `/visits` | 385.7 | 256.2 | 30 | 150 | over |

Ceilings (no-regression caps, blocking with `--enforce-ceilings`):

| Route | Total (kB gz) | Ceiling (kB) | Status |
|---|---|---|---|
| `/consultation/[id]` | 471.0 | 480.5 | ok |
