# PO actions

Only what needs you, as of 23 Nov 2026. Claude checks each step after you say it's done and ticks it here. Never put a
secret value in this file: secrets go only into the store named in the step. The previous long version is in git
history (commit before this one).

---

## 1. Staging (done)

Done by the PO on 23 Nov 2026: staging moved to a new Supabase project in **Mumbai** (ref `vhazryrgpgygduskkrqp`;
the Vercel functions were already in Mumbai, `bom1`). Migrated, seeded, auth settings and hooks set, Realtime public
access off, schema and grants match the snapshot (Drift `schema` job passed). `/api/ready`: ready, schema current.

- [x] **1.6 Critical alert**: cleared by itself (no open alerts; /api/ready all clear, 23 Nov).
- [ ] **1.7 Retire Sydney** (`rzxgkbznyjwrirlufzdw`): pause it after a few days with no issues, then delete it.

## 2. Make staging behave like production (after section 1)

- [ ] **2.1 Background jobs** (reminders, messages, alerts all run through this):
  - Vercel → `clinicos-staging` → Environment Variables, **Production** scope only, then redeploy:
    - `JOBS_RUNNER_SECRET`: new random value (`openssl rand -hex 32`), Sensitive. It must differ from `CRON_SECRET`.
    - `MESSAGING_PROVIDER` = `sink`. The queue runs but nothing is sent.
    - `OPS_ALERT_EMAIL`: an inbox you read daily.
    - `JOBS_DRILL_ENABLED` = `false`.
  - Supabase staging → SQL Editor:
    - `select vault.create_secret('<the same JOBS_RUNNER_SECRET>', 'jobs_runner_secret');`
    - `select vault.create_secret('https://staging.thecliniqai.com/api/jobs/run', 'jobs_runner_url');`

- [ ] **2.2 Sign-in emails through Resend** (password reset, invites). Your `auth.thecliniqai.com` domain is already
  verified in Resend.
  - Resend → API Keys: create `clinicos-staging`, Sending access, domain `auth.thecliniqai.com`.
  - Vercel (Production scope):
    - `RESEND_API_KEY` = that key.
    - `EMAIL_FROM` = `no-reply@auth.thecliniqai.com`.
    - `EMAIL_PROVIDER` = `resend`.
  - Supabase staging → Authentication → Hooks → Send Email → HTTPS
    `https://staging.thecliniqai.com/api/auth/send-email` → generate the secret → put it in Vercel as
    `SEND_EMAIL_HOOK_SECRET`. Redeploy.
  - Request a password reset on staging for your own address and tell Claude it arrived.

- [x] **2.3 Bot check (Turnstile)**: done 23 Nov (Supabase side, then Vercel `TURNSTILE_SECRET_KEY`; an invite was accepted on staging).
  - Cloudflare → Turnstile → Add widget `clinicos-staging`, hostname `staging.thecliniqai.com`, mode Managed.
  - Site key → Vercel `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.
  - Secret key → Vercel `TURNSTILE_SECRET_KEY`, and also Supabase → Authentication → Bot and Abuse Protection →
    CAPTCHA → Turnstile.

- [x] **2.4 Auth settings**: Claude prints the exact list (`node scripts/ci/check-auth-config.mjs --print staging`)
  when you are ready. You apply it in Supabase → Authentication. It takes about 10 minutes of clicks.

## 3. Decisions (answer in chat, one line each is enough)

1. **V2-10 (billing and collections):** go ahead? And for its gate: do you approve, or does Claude approve and merge?
2. **WhatsApp at sign-off:**
   - Now: opt-in. The doctor ticks a box to send the prescription and receipt links.
   - Before: it sent automatically on every sign-off.
   - Keep opt-in, or restore automatic?
3. **Lab uploads:**
   - Now: limited to 4 MB, because Vercel caps the request size.
   - 25 MB needs a different upload design.
   - Is 4 MB acceptable for now?
4. **Two accepted risks until V2-12:**
   - the old v1 API can write a prescription without the allergy check;
   - the new medicine and allergy search routes have no rate limit.
   - Accept?
5. **Today board:** it can stop updating for about a minute after a bulk change, without showing it. Add a quiet
   refresh every 1–2 minutes?
6. **CI time:** the browser-test lane now takes up to 85 minutes. Split it into parallel jobs to roughly halve that?

## 4. Try it on staging (after sections 1 and 2)

- [ ] **4.1 Walkthroughs** (each about 15 minutes, synthetic data, logins from the seed):
  - front desk: `.planning/phases/08-front-desk/08-PO-WALKTHROUGH.md`
  - consult: `.planning/phases/09B-consult-workspace/09B-PO-WALKTHROUGH.md`
  - prescription: `.planning/phases/09C-rx-builder-pdf/09C-PO-WALKTHROUGH.md`
- [ ] **4.2 Device checks** on a real phone and tablet:
  - `08-DEVICE-CHECKLIST.md`, `09B-DEVICE-CHECKLIST.md` and `09C-DEVICE-CHECKLIST.md`, in the same folders.
  - On an iPhone, also: sign in, turn on Airplane mode, sign out. The patient screen must disappear, and Back must show no patient data.
- [x] **4.3 Medicine catalogue on staging:** loaded by the PO into Mumbai on 23 Nov (CDCI and OPD diagnoses, with
  the fixed `scripts/seed-cdci.ts`).
- [ ] **4.4 Approve the merged phases:** V2-05 to V2-09c are merged. Each has a `*-VERIFICATION.md` in its
  `.planning/phases/` folder. Say "approved", or list what to change.

## 5. Later (not needed now)

- **Nightly checks of staging settings:** a Supabase read-only access token for the `staging-readonly` environment
  (`SUPABASE_ACCESS_TOKEN_STAGING_RO`). If Supabase offers only an account-wide token, don't create it; tell Claude.
- **Staging backups to Cloudflare R2** (bucket, API token, the `staging-backup` GitHub environment), then the backup
  and restore drills.
- **MSG91 (WhatsApp) webhook:** send the secret as an `x-webhook-secret` header instead of in the URL. Needed before
  WhatsApp is switched on anywhere.
- **At go-live:**
  - make the GitHub repo private (after upgrading to GitHub Team);
  - Vercel Pro;
  - production gets its own separately generated secrets;
  - AWS Mumbai backups.

---

## 6. V2-15: production readiness and UAT start (G6), ordered (rewritten 2026-12-13 at the PR-3 close)

Runbooks written by Claude; each has a "verify" block whose output you paste back (ids and counts only, never secrets or
patient data). **"Needs PR-3"** = the tooling arrives with PR-3 (stacked on PR #62; merges after G5); everything else can start now.
Legal pages wait on decision D2; Vertex/AI is required only if the scribe is switched on at UAT start (D4).

- [ ] **6.1 Legal pages and Razorpay KYC** (longest lead time). Decide D2 (in-app pages or your own site); start or finish KYC.
  `docs/runbooks/razorpay-live.md`. Not in PR-3 (D2 pending).
- [ ] **6.2 Secret rotation (C49), start now.** `node scripts/prod/secret-inventory.mjs --vercel --github-secrets` (names only),
  rotate or revoke each line, revoke `SUPABASE_ACCESS_TOKEN`, fill `docs/ops/secret-rotation.md`.
- [ ] **6.3 Staging migrations** to 000199 now, then 000200-000206 as PR-1/2/3 merge (`docs/runbooks/staging.md`).
- [ ] **6.4 Supabase production (needs PR-3).** New organisation and Free project in Mumbai per `docs/runbooks/production-setup.md`
  §1-§3 (auth settings, Realtime public access off, private buckets).
- [ ] **6.5 AWS backup stack (needs PR-3; before the first migrate dispatch, which now always dumps first).**
  `docs/ops/backup-restore.md` §2: production age keys, Storage S3 key, SSM parameters, render with
  `node ops/backup/production/render.mjs --out <file> --params <your params.json> --project-ref <ref> --account-id <id>`,
  `aws cloudformation deploy`, confirm the e-mail subscription, step 7a (SCP or permissions boundary so only the scheduler and
  your admin can start the build), step 8 (create the `PreMigrateWriterUser` access key; store it only as the GitHub `production`
  secrets; rotate every 90 days). Verify §3: an on-demand build, two consecutive scheduled dumps, a FORCE_FAIL build that sends the
  alert e-mail, the IAM simulation (writer cannot read or delete; StartBuild denied), an override build refused by the pins.
  This also covers 13C-P3 (on-demand `ops.backup_requests` handling on production).
- [ ] **6.6 GitHub Environment `production` (needs PR-3).** `production-setup.md` §4: you as required reviewer, feature/v2 only,
  5 secrets and 8 variables (including `SUPABASE_PROJECT_REF_STAGING`, which the target guard uses to refuse the staging ref).
- [ ] **6.7 Migrate production (needs PR-3).** Dispatch `production-migrate` and approve twice (`docs/runbooks/production-migrate.md`
  §3). Approving `plan` approves the code at that feature/v2 commit. Keep the "Pre-migrate archive (digest authority)" line from the
  run summary: a restore of that archive needs its SHA-256.
- [ ] **6.8 Bootstrap (needs PR-3).** `docs/runbooks/production-bootstrap.sql` with `-v` values (admin user id, live plan id,
  supplier name and GST state, support e-mail, UAT feedback link, optional support phone); then fetch the plan with the live key
  (`production-setup.md` §7, `curl -u "<key id>"` prompts for the secret). Load the CDCI and diagnoses catalogues with the existing
  scripts pointed at production (§8). Hooks and Vault runner secrets via the Vault UI (§5).
- [ ] **6.9 Vercel production.** `bom1`, env vars per the schema, Skew Protection, the domain (also needed for `security.txt`,
  e-mail DNS and the legal pages). Set `NEXT_PUBLIC_RUM_SAMPLE_RATE=0.25` (check with `node scripts/prod/realtime-sizing.mjs`).
- [ ] **6.10 Resend production (not SES).** `docs/runbooks/email-production.md` §4: domain DKIM/SPF/DMARC, key, Send Email hook; one
  signup code received; verify with `node scripts/prod/verify-email.mjs`.
- [ ] **6.11 Razorpay live.** `razorpay-live.md`: keys, webhook secret, live Standard plan (176882 paise) via the bootstrap, Rs 5 UPI
  and card mandates, cancel test (in the Razorpay Dashboard), one live `uat` redemption; verify webhooks with
  `node scripts/prod/verify-webhook-delivery.mjs`; fill `15-LIVE-PAYMENTS-CHECKLIST.md`. If KYC is late, choose the comp fallback
  (`platform.set_comp`) in writing.
- [ ] **6.12 MSG91.** Appointment-reminder templates approved; production provider and webhook secret configured (section 8).
- [ ] **6.13 Platform admin on production.** Dedicated identity, two TOTP factors, one break-glass drill
  (`platform-admin-bootstrap.md`, `platform-admin-break-glass.md`); approve the retention rules after a dry run (13C-P4).
- [ ] **6.14 Monitoring.** Uptime monitor on `/api/health` and `/api/ready` every 5 minutes, keyword `"status":"ready"`
  (`docs/runbooks/uptime.md`); production alert drill with `node scripts/ops/alert-drill.mjs --print` (`alerts.md` §3).
- [ ] **6.15 Readiness (needs PR-3).** `node scripts/prod/check-readiness.mjs --print`, run the printed queries, then
  `--pasted <dir>` (`production-setup.md` §10). It fails while `security.txt` holds `REPLACE-ME`.
- [ ] **6.16 security.txt, CERT-In, retention.** Contact and expiry in `public/.well-known/security.txt`; the CERT-In channel in
  `docs/runbooks/incident.md` §8; confirm the retention schedule (V2-13 P-2/P-3/P-4).
- [ ] **6.17 G6 restore drill (needs PR-3).** On the post-bootstrap synthetic dump (CTO-1), `docs/runbooks/restore-drill.md`, with
  `--expect-sha256` from the producer record (CodeBuild log or the migrate run summary).
- [ ] **6.18 UAT.** Set the UAT exit date (SUB-D11); recruit 5 clinics; run `docs/runbooks/uat-campaign.sql` (codes only in a
  mode-600 CSV; `ai_preview` per D4); send invites (`docs/uat/invite-*.md`); delete the CSV after sending.
- [ ] **6.19 Real devices.** R1-R15 on 4 devices (`15-DEVICE-RUN.md`), incl. a low-end Android and the R12 installed-PWA mandate.
- [ ] **6.20 Performance budgets.** Approve the route-JS budgets (measured ceilings) and the LHCI budgets for Today and the consult
  (06-07 R-5: a budget change needs you). `docs/runbooks/performance.md`.
- [ ] **6.21 AI (only if the scribe is switched on at UAT start, D4).** Vertex `asia-south1`, logging off, budget alert, kill-switch
  drill (section 9).
- [ ] **6.22 Voice-bot vendor DPA** (only if `/api/v1` is enabled for any UAT clinic; errata X2).
- [ ] **6.23 G5 sign-off** of the risk register and the staging header/Realtime checks (PR #62).
- [ ] **6.24 Go or no-go.** Read `.planning/phases/15-production-readiness-uat-launch/G6-CHECKLIST.md` (regenerate with
  `node scripts/prod/g6-checklist.mjs --ci-run <id> --sha <sha> --verified <your pasted results.json> --out ...`) and decide.

### 6b. Open items from PR-3 (decisions not taken by Claude)

- **Staging `ops.backup_requests` are not handled.** The staging backup (`.github/workflows/backup.yml`, R2) does not read them, so
  tenant archive and purge stay blocked on staging (production is handled by the AWS stack, 6.5).
  *Recommendation (not decided):* add the same list/report step to the staging backup in a small forward-fix PR before you try
  archive or purge on staging; until then accept that lifecycle runs are production-only. Your call.
- **Pre-migrate dump on a GitHub-hosted runner** (adversarial review / lane C3): the dump is age-encrypted before upload, but the
  plaintext sits briefly on the shared runner, which conflicts with FT-02 / R-30 (no production backup on a shared CI runner).
  *Recommendation (not decided):* accept it for the first migrations (synthetic data only), and move the pre-migrate dump to the
  CodeBuild project (started from the workflow over OIDC) before the first migration that runs after real clinic data exists
  (V2-16). Your call.
- **V2-16 backlog candidate: a `platform.*` cancel-subscription RPC.** There is no RPC to cancel a provider subscription; today
  the UAT-slip runbook cancels in the Razorpay Dashboard. Candidate: `platform.cancel_subscription`, queueing
  `billing_internal.queue_cancel`, aal2 and audited like its siblings.

## 7. V2-10: billing and collections (after the V2-10 merge)

- [ ] **10-P1 Staging migrate and walkthrough (not delegated).**
  - Migrate staging to 000144 with the usual approval-gated workflow. Deploy the new app build **together with** the
    migration: from 000142 the previous build's direct bill-line edits are refused.
  - Check one receipt PDF on staging. It now embeds the IBM Plex Sans font files; ₹ must print, not "Rs." or "¹".
  - 10-minute walkthrough on a phone, synthetic data:
    1. Doctor: Sign & Bill. The fee starts at the clinic's own fee.
    2. Desk: collect part of the bill, then the balance.
    3. Owner: refund part of it, then void the bill.
    4. Print and share the receipt.
    5. Open Billing → Collections and filter by UPI.
- [ ] **10-P2 Clinic fees.** In Settings, set each staging clinic's consultation and follow-up fee. Sign & Bill no
  longer falls back to ₹500; with no fee set, the field starts empty.
- [ ] **10-P3 GST check (answer only if the CA disagrees).** Ask a CA to confirm that clinic consultation receipts need
  no GST lines. Today the receipt shows the clinic GSTIN when one is set, and a "Tax / GST" line only when tax is not zero.
- [x] **10-P4 Collections in the menu (decision, one line).** The new Collections register is reached from Billing &
  Reports and the old `/billing/register` link; it has no menu entry of its own, because adding one changes IA §3.2.
  Add a menu entry for owner, admin and receptionist?
  **Done (CTO yes): built in V2-11 11-03 (`lib/nav/nav-for-role.ts` "Collections" for every role holding billing:view: owner, admin, receptionist; `tests/nav/nav-for-role.spec.ts`).**
- [x] **10-P5 Live badge can show "Live" while signals are not arriving (decision, one line).** Found while
  root-causing a CI test that failed once (CI 46192757178). The local Realtime server restarts its tenant every 10 minutes. A screen
  that joined before the restart stays "Live" but receives nothing until the 12 s heartbeat check catches up, so a change made elsewhere
  can take up to about 12 s to appear instead of under 1 s. Have the live client rejoin when a heartbeat check finds a change it was never
  told about (a small change to the shared live client, planned in V2-14)?
  **Done (CTO yes): built in V2-11 11-00 (`lib/live/live-channel.ts`, `live-core.ts` deaf-channel rule; see 11-NOTES "## 11-00").**

## 8. V2-12A: messaging, reminders, rate limiting and API v1 (after the V2-12A merge)

- [ ] **12A-P1 MSG91 `appointment_reminder` template.** Register it in MSG91 and get Meta approval, then tell Claude the
  template id. Until then `MESSAGING_PROVIDER=sink` on staging (no reminder reaches a patient). Text (category UTILITY,
  language en, name `appointment_reminder`):
  - Header: `Appointment Reminder`
  - Body: `Hello {{1}}, this is a reminder of your appointment at {{2}} on {{3}} at {{4}} with {{5}}. Please confirm if you will be attending, or choose Reschedule or Cancel below.`
  - Footer: `Reply STOP to opt out`
  - Quick-reply buttons: `Confirm`, `Cancel`, `Reschedule`
  - Samples: {{1}} Rahul, {{2}} Pune Care Clinic, {{3}} 3 Dec 2026, {{4}} 10:30 am, {{5}} Dr. Aditi Rao
- [ ] **12A-P2 Meta re-approval of changed templates.** The footer of every WhatsApp template changed to
  `Reply STOP to opt out` (the old ClinicQ brand footer is gone). Re-submit through the PO-run msg91 template sync:
  appointment_booked, appointment_rescheduled, appointment_cancelled, prescription_ready, receipt_issued,
  lab_report_uploaded, referral_letter_issued, consultation_documents, appointment_reminder, follow_up_due,
  pediatric_vaccine_due, balance_due_reminder (the 12 entries of `lib/messaging/templates/whatsapp-templates.json`).
- [ ] **12A-P3 MSG91 webhook header.** Send the secret as the `x-webhook-secret` header (already listed in section 5;
  STOP replies arrive on this webhook, so it is needed before WhatsApp is switched on anywhere).
- [ ] **12A-P4 `RATE_LIMIT_KEY_SECRET` (before deploying 12A).** Set it on staging and on production, each with its own
  value (`openssl rand -hex 32`), in the Vercel environment only. The app refuses to boot in staging or production
  without it, and the value must not equal any other secret.
- [ ] **12A-P5 API v1 stays off (nothing to do now).** To enable it in one environment, all three are needed: SQL
  `update public.platform_settings set api_v1_enabled = true where id;`, the env `API_V1_ENABLED=true`, and the clinic
  owner's switch on the developer settings page. Every API key created before 12A was revoked (their hashes could not
  be re-hashed); issue new ones, which need a scope and an expiry of at most 730 days.
- [ ] **12A-P6 Voice-bot vendor.** DPA and India data-residency confirmation before any production API key is issued
  (VERIFICATION_LOG 2026-11-15).
- [ ] **12A-P7 FYI, no action: webhook header rename.** `X-ClinicQ-Signature` and `ClinicQ-Webhook/1.0` keep their names
  (wire contract, no external consumer). The rename with a dual-header period is planned in V2-14.

## 9. V2-12B: AI Scribe (Preview) — the scribe ships switched off (both switches)

- [ ] **12B-P1 Google Cloud projects (AI-17).** Create a dedicated production AI project and a separate eval project. In both:
  Vertex AI API on; **caching off** (save the `GET` cache-config output as a file for Claude); request-response logging off; never
  Grounding with Google Search; a Vertex quota (requests and tokens per minute) and a budget alert to your email. Accept the Google
  Cloud Data Processing Addendum. Ask the account team for zero data retention and write down the answer (AIR-9). Send Claude the
  four files (cache-config output, logging setting, quota and budget screenshots, ZDR answer) for `12B-VERIFICATION.md`.
- [ ] **12B-P2 Production key.** A service account with the role `roles/aiplatform.user` only. Create a JSON key, run
  `base64 -w0 key.json`, and put the result in Vercel (staging and production) as `GOOGLE_VERTEX_CREDENTIALS` (Sensitive), with
  `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION=asia-south1`, `AI_PROVIDER=vertex`, `AI_MODEL_ID=gemini-3.5-flash-lite`. Keep
  `AI_ENABLED=false`. Delete the key file. Never put it in `.env` or the repository.
- [ ] **12B-P3 Eval run (L3).** Create the GitHub Environment `ai-eval` (you as the required reviewer, branch `feature/v2`) with the
  eval project's budget-capped key as secrets `AI_EVAL_VERTEX_PROJECT`, `AI_EVAL_MODEL_ID`, `AI_EVAL_VERTEX_CREDENTIALS`. Run the
  workflow **AI L3 eval** from `feature/v2` and send Claude the run link. Claude has an isolated reviewer check the report.
- [ ] **12B-P4 Switch on (only after 12B-P3 passes and is reviewed).** Set `AI_ENABLED=true` in Vercel and redeploy, then run the SQL
  in `docs/ops/ai-runbook.md` §1 to turn on the `ai.scribe` platform switch. `/api/ready` then shows `providers.ai: "configured"`.
- [ ] **12B-P5 Texts (PO-12 delegation).** Read and accept or change the AI terms (version `ai-terms-v1`) and the patient notice in
  `lib/integrations/ai/terms.ts` (they show on Settings → AI (Preview) and at patient registration). A change makes a new version.

## 10. V2-11: profile, registers, staff, settings and public pages (after the V2-11 merge)

- [ ] **11-P1 Staging migrate and walkthrough (not delegated).**
  - Migrate staging to 000175 (000170 to 000175, in order, after 000169) with the usual approval-gated workflow. Deploy the new app build **together with** the migrations.
  - Then a 15-minute walkthrough on a phone, synthetic data:
    1. Owner: invite a receptionist to a real inbox through Resend (see 11-P2). Set the password; the receptionist lands on Today.
    2. Owner: suspend the receptionist, then reactivate. The receptionist's open tab shows no data on its next action.
    3. Owner: enrol TOTP on the owner account (Profile → Security). Sign out and in; the sign-in asks for the code.
    4. Open one patient profile with documents. Upload a document, then void it.
    5. Open the registers (Patients, Visits, Referrals). Filter, search, go to page 2 and back.
- [ ] **11-P2 Resend for invites and sign-in emails (as the plan).** PO-ACTIONS 2.2 must be done before 11-P1's invite step.
- [ ] **11-P3 Hosted auth settings (as the plan, extended).** In Supabase → Authentication, check and turn on:
  - TOTP MFA is enabled, and "Secure email change" is on (as the plan).
  - "Secure password change" is on (A L-5).
  - "MFA method added" and "MFA method removed" notifications, with the subjects and bodies of `supabase/templates/mfa_factor_enrolled.html` and `supabase/templates/mfa_factor_unenrolled.html`. Do not turn these on until FF-19 is merged. The send-email hook route drops these two types today (FF-19), so the emails would not arrive.
  - Print the exact settings with `node scripts/ci/check-auth-config.mjs --print staging` (read-only).
  - Staging and production are served directly on Vercel, with no proxy or trusted proxy in front. The public-token limiter trusts the first `x-forwarded-for` entry, which Vercel overwrites. A proxy in front that does not overwrite the header would let a client choose its rate-limit bucket.
- [ ] **11-P4 Decision (one line): require aal2 on every screen once an owner enrols TOTP?** Today aal2 is needed only for sensitive actions, as AUTH §4.6 is written (adversarial review MEDIUM-2). Answer yes or no. Nothing changes until you answer.
- [ ] **11-P5 gitleaks finding on the V2-13 branch (decision, one line).** The gitleaks security job flags a finding in `supabase/tests/database/idempotency.test.sql` on the V2-13 branch. Choose one: delete the old branch, or approve an ignore entry. Claude waits for your choice before changing that branch.

## 12. V2-13b: SaaS subscriptions (PR #43, after its merge)

- **13B-P1** Razorpay test-mode keys and a test webhook secret in staging Vercel: `BILLING_PROVIDER=razorpay`, `RAZORPAY_KEY_ID`
  (`rzp_test_…`), `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (16+ characters); create the Standard plan for 176882 paise
  in the Razorpay Dashboard and send Claude the plan id (Claude prints the `platform.create_plan_price` snippet).
- **13B-P2** Razorpay test-mode checklist on staging (mandate, first charge, failure → pending/halted, cancel, real webhook delivery,
  `customer_notify=false`); record ids only. Re-check the synthetic webhook fixtures against real test-mode payloads.
- **13B-P3** Installed-PWA mandate check on an Android phone and an iPhone (UPI Intent, card, QR; interrupted and recovered).
- **13B-P4** MSG91 `account_billing` template approval (only to turn WhatsApp billing notices on; email is live).
- **13B-P5** Staging migration of the 13b migrations (not delegated).
- **13B-P6** Hosted Auth: "Allow new users to sign up" ON (staging, then production) with this merge. Code-less trial checkout
  stays closed until `platform_settings.public_signup_open = true` and `supplier_gstin` (+ `supplier_state`,
  `supplier_legal_name`) are set: no debit without a GSTIN.
- **13B-P7** Approve the six billing retention rules (000186: `webhook_payloads_90d`, `incomplete_clinics_7d`,
  `unconfirmed_users_7d`, `billing_notices_13m`, `billing_findings_13m`, `saas_billing_8y`) in production after a reviewed dry run
  (`platform.retention_dry_run_all`, then `platform.approve_retention_rule`), as for V2-13 P-1. Until then they only count.
- **13B-P8** (13b-ii, coupons) Razorpay test-mode offer checklist (SUB §14.9) before any percent/amount coupon: a flat offer with
  `offer_id` and a future `start_at` (authorisation stays ₹5, the first debit is discounted), offer cycles end on time, "On Payment
  Failure = block", an expired offer while linked, the longest future `start_at` accepted for UPI and card (UAT codes defer for
  months). Only then set `platform_settings.offer_coupons_enabled = true` and register the Dashboard offers
  (`platform.register_provider_offer`, docs/runbooks/subscriptions-sql.md "Coupons").
- **13B-P9** (13b-ii) The UAT campaign: the UAT exit date (`free_until`, SUB-D11) and the tester emails; Claude prints the
  `platform.create_coupon` / `generate_codes` snippet, you send each tester their link (`/onboarding/billing?code=…`). Codes are shown
  once: keep the export private.
- **13B-P10** (13b-ii) Razorpay test-mode refund checklist on staging: normal and `optimum`, partial and full, `refund.processed` /
  `refund.failed` delivered, a refund made by hand in the Dashboard imported by the next reconcile; record ids only.
- **13B-P11** (13b-ii) Retention: the `saas_billing_8y` rule now also counts refunds and the coupon redemptions invoices reference (all
  kept 8 years, counts only); confirm the description in the next `platform.retention_dry_run_all` review.
- **13B-P12** (13b-ii) GST: declare SaaS credit notes in GSTR-1 (manual in v2.0) and mark the FY done with
  `update public.platform_settings set credit_notes_reported_through_fy = '<fy>';` (the `credit_note_reporting_due` alert warns from
  1 November).
- [x] **11-P5 gitleaks finding on the V2-13 branch (decision, one line).** Done 2026-11-30: the PO deleted the old V2-13 branch and approved the V2-13b fingerprint (d9b403af). The gitleaks security job flags a finding in `supabase/tests/database/idempotency.test.sql` on the V2-13 branch. Choose one: delete the old branch, or approve an ignore entry. Claude waits for your choice before changing that branch.

## 13. V2-13c: platform admin portal and tenant data lifecycle (PR #46, after its merge)

- **13C-P1** Staging migration of 000187-000191 (not delegated).
- **13C-P2** A dedicated platform-admin identity on staging (separate email), the `platform_admins` row by the runbook snippet
  (`docs/runbooks/platform-admin-bootstrap.md`), two TOTP factors on two devices, open `/platform` (5 minutes). Repeat on production at
  V2-15 (15-02), including one dashboard break-glass drill (`docs/runbooks/platform-admin-break-glass.md`).
- **13C-P3** Production: built in PR-3 (the AWS stack polls `ops.backup_requests` hourly and reports through
  `public.backup_request_report_system`); done when you deploy it (6.5). Staging is still not handled: see 6b.
- **13C-P4** After deploy, approve the two lifecycle rules once from a dry run (`platform.retention_dry_run_all`, then
  `platform.approve_retention_rule('tenant_archive' | 'tenant_purge', …)`; `docs/runbooks/tenant-lifecycle.md`). Each purge batch still
  needs your typed approval on `/platform/lifecycle`.
- **13C-P5** Storage quota: `platform_settings.storage_quota_bytes` is 1 GB (Supabase Free); raise it with the Pro upgrade (exports are
  refused above 70 % usage).

## 11. V2-13: DPDP lifecycle (after the V2-13 merge)

- **P-1 (right after the production deploy):** run `select platform.retention_dry_run_all('<your platform admin uuid>');` in the SQL editor,
  read the counts, then approve the 12 housekeeping rules (communications, notifications, share tokens, AI metadata, command results,
  rate limits, idempotency keys, API usage, error events) with `select platform.approve_retention_rule('<rule>', '<run id>', '<note>',
  '<your uuid>');` per rule. Until then these tables are not purged. Clinical, identity, billing, consent, audit and staff rules stay in dry
  run until the first horizon approaches (years away).
- **P-2:** confirm or change the adopted retention schedule (DATA_HANDLING §5, V2-13 update; clinical 7 years after the last visit, 3-10
  per clinic). The delegated default applies until you say otherwise.
- **P-3:** confirm D-13: an erasure before the horizon deletes messages, reminders, share links and AI links, and keeps the patient's
  files and clinical record under the legal hold until the horizon.
- **P-4:** accept the residual that a service-role tenant delete removes that clinic's audit trail with it, until V2-13c's purge RPC owns
  tenant deletion (FF-3).
- **P-5 (optional):** the new Settings nav entry "Privacy" for owner and admin.

