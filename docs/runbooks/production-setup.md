# Runbook: production setup (Supabase, Vercel, GitHub)

Environments plan C8; PO decisions of 2026-12-21 (D3 MSG91 from day one, D4 reuse the verified Resend domain, D5 own
Supabase organisation, D6 backups to Google Cloud Storage asia-south1 in a separate GCP project, no AWS: §6). Done once by the PO; Claude checks names, refs and read-only
endpoints only. Never paste a value into chat, a ticket or the repository. Demo is set up the same way with the
differences in `docs/runbooks/demo.md` §6.

## 1. Supabase project

1. Sign in as admin@thecliniqai.com with MFA on. Organisation `clinicos-production` (Free; billing email = the ops
   inbox, so pause and quota warnings reach you). Do not add your older Supabase account as Owner or Administrator
   (the Free plan counts 2 active projects across every organisation where a user is Owner/Admin).
2. Project `clinicos-production`, region **South Asia (Mumbai) ap-south-1**, Postgres 17, a strong database password
   in the password manager. SSL enforcement and network restrictions on if the plan offers them.
3. Record the project ref (not a secret) in `docs/v2/VERIFICATION_LOG.md`. It must differ from staging's and demo's.
4. Copy the **Session pooler** URL (port 5432; GitHub runners have no IPv6) for the owner role into the password
   manager. Copy the publishable key (`sb_publishable_…`) and the secret key (`sb_secret_…`); never the legacy
   anon/service-role JWTs (the app refuses them).
5. Confirm `pg_cron`, `pg_net` and `supabase_vault` are available (`docs/runbooks/jobs.md` §2).

## 2. GitHub (repository → Settings)

**Variables (Actions → Variables → Repository):** `SUPABASE_PROJECT_REF_STAGING`, `SUPABASE_PROJECT_REF_PRODUCTION`,
`SUPABASE_PROJECT_REF_DEMO` (refs are not secrets; every production and demo job checks its target against all three).

**Environments:**

| Environment | Protection | Secrets | Variables |
|---|---|---|---|
| `production` | required reviewer: you; deployment branches: **`main` only**; "Prevent self-review" off (you are the only reviewer) | `PRODUCTION_DB_URL` (owner Session pooler URL; the fresh-backup gate also reads the backup record with it), `PRODUCTION_SECRET_KEY` (`sb_secret_…`) | `PRODUCTION_ORIGIN` = `https://app.thecliniqai.com` |
| `production-readonly` | no reviewer; deployment branches: **`main` only** | `PRODUCTION_DB_URL_RO` (user `clinicos_drift_ro.<ref>`; after the first run, `production-migrate.md` §4) | none |

Branch rules for `main` (Settings → Rules): require a pull request, block force pushes and deletion, only you can merge.
The repository's **default branch** is `main` (`feature/v2` until `staging.md` §14 is done): the schedules, the demo's
daily reset among them, run there (`demo.md` §7).

## 3. Vercel project

1. Team "The CliniQ AI" → New project `clinicos-production` from the repository; framework Next.js; functions region
   `bom1` (`vercel.json` pins it). **Production branch: `main`.**
2. Settings → Git: disable preview deployments (or an Ignored Build Step that builds only `main`). Settings →
   Environments → Production: turn **off** "Auto-assign custom production domains" (you promote each build after its
   migration, `production-migrate.md` §3). Turn on Skew Protection. Deployment Protection: Standard (the custom domain
   stays public: the Send Email hook must reach it).
3. Environment variables, every one scoped to **Production only**, secrets marked Sensitive, each generated fresh for
   production (`openssl rand -hex 32`), never copied from staging or demo:

| Name | Value |
|---|---|
| `APP_ENV` | `production` |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` | the production project's |
| `NEXT_PUBLIC_APP_URL` | `https://app.thecliniqai.com` |
| `CRON_SECRET`, `JOBS_RUNNER_SECRET` (different values), `SESSION_CONTEXT_SECRET`, `RATE_LIMIT_KEY_SECRET`, `ERROR_INGEST_KEY` | generated |
| `JOBS_DRILL_ENABLED`, `AI_ENABLED`, `API_V1_ENABLED` | `false` |
| `OPS_ALERT_EMAIL` | the ops inbox (required) |
| `MESSAGING_PROVIDER` | `msg91` (required: production refuses `sink`/`disabled`; D3) |
| `MSG91_AUTH_KEY`, `MSG91_INTEGRATED_NUMBER` (or `MSG91_SENDER_ID`), `MSG91_WEBHOOK_SECRET` (generated) | MSG91 |
| `EMAIL_PROVIDER`, `EMAIL_FROM`, `RESEND_API_KEY` | `resend`, an address on the verified domain (D4), a key named `clinicos-production` |
| `SEND_EMAIL_HOOK_SECRET` | from the production Send Email hook (§4) |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | the Cloudflare widget for `app.thecliniqai.com` (not a test key) |
| `PWNED_CHECK` | `on` |
| `BILLING_PROVIDER`, `RAZORPAY_*` | unset until Razorpay KYC; then `razorpay` with **live** keys (`docs/runbooks/razorpay-live.md`) |

Never set: `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `MESSAGING_WEBHOOK_SECRET`, `R2_*`,
`STORAGE_PROVIDER`, `DIAG_ERROR_ROUTE_ENABLED=true`, `SITE_NOINDEX=true`, `TEST_NOW` (the build refuses them). The build
also refuses `APP_ENV=production` from any branch but `main`. Claude reads the build log (offending **names** only).

## 4. After the first migration (`production-migrate.md` §4)

1. **Vault** (SQL editor; `docs/runbooks/jobs.md` §2): `jobs_runner_secret` (the production `JOBS_RUNNER_SECRET`),
   `jobs_runner_url` (`https://app.thecliniqai.com/api/jobs/run`), `ops_error_ingest_key_sha256` (SHA-256 hex of
   `ERROR_INGEST_KEY`, `docs/runbooks/error-sink.md` §2). Check: `POST /api/jobs/run` without a bearer → 401.
2. **Auth settings**: apply `node scripts/ci/check-auth-config.mjs --print production` (Site URL, no redirect URLs,
   JWT expiry 900, 8-digit codes for 600 s, templates, notifications, CAPTCHA Turnstile, TOTP MFA on, phone off).
3. **Hooks**: Send Email (HTTPS) → `https://app.thecliniqai.com/api/auth/send-email`, its secret into Vercel
   `SEND_EMAIL_HOOK_SECRET`, redeploy. Customize Access Token → Postgres `private.session_age_token_hook` (only after
   the migration, or every sign-in fails).
4. **Realtime**: public access off (as on staging).
5. **Reference data**: `production.yml` task `reference-data`, with the commit in `confirm` (`production-migrate.md` §6).
6. **Platform admin and plan price**: `docs/runbooks/platform-admin-bootstrap.md` with
   `docs/runbooks/production-bootstrap.sql` (fill the placeholders in the SQL editor only).
7. **Domain**: remove `app.thecliniqai.com` from the old v1 Vercel project, add it to `clinicos-production`, update the
   Cloudflare CNAME (DNS only) if Vercel shows a new target.

## 5. Readiness

`node scripts/prod/check-readiness.mjs --origin https://app.thecliniqai.com` must print READY before any real patient:
security.txt filled, the fresh-backup gate built and wired into `production.yml` (C9), the bootstrap SQL still
placeholders only, `/api/health` on `bom1` with a release, `/api/ready` ready with the schema current. Then the G6 checklist
(`scripts/prod/g6-checklist.mjs`).

## 6. Production backups (Google Cloud, C9)

Before the first real patient (G6), in a **separate** Google Cloud project used only for backups (D6), from Cloud
Shell in a fresh clone of this repository at `main`: `PROJECT_ID=<backup project> ops/backup/production/setup.sh <step>`
for `apis`, `bucket`, `accounts`, `secrets` (hidden prompts: the owner **Session pooler** URL of production, port 5432,
and the production Storage S3 key id and secret from Supabase → Storage → S3 Connection), `build`, `deploy` (two
**new** age key pairs: only their `age1…` public lines), `schedule`, `alerts` (the ops inbox). Then two scheduled runs
`ok`, `drill-fail` (the alert e-mail arrives), and the G6 restore drill (`docs/runbooks/backup-restore.md` §12.5).
Full design, alerts and restore: `docs/runbooks/backup-restore.md` §12.

## Verify block (paste back; ids and counts only)

```
production ref recorded, differs from staging and demo: yes/no
GitHub environments production / production-readonly with branch main only: yes/no
first migrate run id: <run id>; applied migrations: <count>
reference-data run id: <run id>
check-readiness failing checks: <ids>
backup project: two ops.backup_runs rows ok (counts only): yes/no; drill-fail alert e-mail received: yes/no
```
