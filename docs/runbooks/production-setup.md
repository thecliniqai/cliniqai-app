# Runbook: production environment setup (Supabase, Vercel, migrations, bootstrap)

V2-15 plan 15-01 steps 4 and 5; roadmap §17.1 "Infrastructure" and "New production Supabase project"; decisions D-2, D-3.
Run by the PO, in this order. Agents never connect to, create or configure the production project; they wrote this page
and the scripts it names, and they answer questions about it. Paste back only what each **Verify** block asks for: ids,
counts, flags and versions. Never paste a key, a password, a connection string, an e-mail address or patient data.

Related: `docs/runbooks/production-migrate.md` (the approval-gated migrate workflow), `docs/runbooks/production-bootstrap.sql`
(the one-time bootstrap), `docs/runbooks/platform-admin-bootstrap.md`, `docs/runbooks/email-production.md`,
`docs/runbooks/razorpay-live.md`, `docs/runbooks/uat.md`, `.planning/PO-ACTIONS.md` §6.

## 0. Before you start

- Secret inventory and rotation done or in progress (PO-ACTIONS 6.1, `docs/ops/secret-rotation.md`); production secrets
  are new values, never reused from staging or the test project.
- MFA on every provider account (Supabase, Vercel, GitHub, Razorpay, Resend, AWS, DNS host).
- The production domain is chosen (needed for the Vercel project, `security.txt`, email DNS and the Razorpay webhook).

## 1. Supabase organisation and project (FT-01)

1. Create a **new organisation** (not the staging or test one) on the **Free** plan.
2. Create the project: region **Mumbai (`ap-south-1`)**, a long random database password stored only in your password
   manager. Note the 20-character **project ref** (an id, not a secret).
3. Project settings: enable **SSL enforcement** and **network restrictions** if the Free plan offers them (roadmap marks
   this *Unconfirmed*; record what the dashboard shows).
4. Do not create a clinic, an Auth user or a bucket by hand: everything comes from the migrations and the bootstrap.

**Verify:** `project ref: <20 chars>`, `region: ap-south-1`, `plan: Free`, `SSL enforcement: on|not offered`,
`network restrictions: on|not offered`.

## 2. Auth settings (hosted, by hand)

Print the checklist for production and set each dashboard value exactly as printed (the floors in
`supabase/auth-policy.json` cannot be lowered for production):

```bash
node scripts/ci/check-auth-config.mjs --print production
```

It covers MFA (TOTP), secure email change, secure password change, password rules, CAPTCHA (Turnstile, secret in the
Supabase CAPTCHA settings), session settings and the redirect URLs on the production domain. Hooks are set in §5.

**Verify:** `auth checklist applied: yes`, the date.

## 3. Realtime and Storage

- Realtime: **public access off** (Realtime settings > disable "Allow public access"); the app uses private channels only.
- Storage: the buckets are created by the migrations (prescriptions, lab documents, tenant exports) and are all private.
  Do not create or make public any bucket by hand.

**Verify** (SQL editor, after §6):

```sql
select count(*) filter (where public) as public_buckets, count(*) as buckets from storage.buckets;
-- expected: public_buckets 0
```

## 4. GitHub Environment `production` (for the migrate workflow)

Repository Settings > Environments > New environment `production` (lower case, exactly):

1. **Required reviewers:** you (the PO). **Prevent self-review** off (you dispatch and approve).
2. **Deployment branches:** selected branches, `feature/v2` only.
3. Environment **secrets**: `PRODUCTION_DB_URL` (the Supavisor **session pooler** URL from Project Settings > Database,
   with the database password; GitHub runners have no IPv6, so not the direct `db.<ref>` host),
   `PRODUCTION_BACKUP_S3_ACCESS_KEY_ID`, `PRODUCTION_BACKUP_S3_SECRET_ACCESS_KEY` (an access key of the pre-migrate writer
   IAM user `PreMigrateWriterUser`, the `PreMigrateWriterUserName` output of the AWS backup stack: PutObject on
   `pre-migrate/*` only; `docs/ops/backup-restore.md` §2 step 8), `PRODUCTION_STORAGE_S3_KEY_ID`,
   `PRODUCTION_STORAGE_S3_SECRET` (Project Settings > Storage > S3 access keys, read access for the dump's Storage copy).
4. Environment **variables**: `SUPABASE_PROJECT_REF_PRODUCTION` (the ref from §1), `SUPABASE_PROJECT_REF_STAGING` (the
   staging project's ref, not a secret: the migrate guard refuses to run when the production ref equals it, so a staging
   URL and ref pasted here by mistake are caught), `PRODUCTION_BACKUP_AGE_RECIPIENTS`
   (two `age1...` public keys: primary and break-glass, the same pair as the scheduled production backups),
   `PRODUCTION_BACKUP_S3_ENDPOINT`, `PRODUCTION_BACKUP_S3_BUCKET`, `PRODUCTION_BACKUP_S3_REGION` (`ap-south-1`),
   `PRODUCTION_STORAGE_S3_ENDPOINT` (`https://<ref>.supabase.co/storage/v1/s3`), `PRODUCTION_STORAGE_S3_REGION`
   (`ap-south-1`).

Every migrate run takes the pre-migrate dump, the first one on the empty project included (an empty dump), so the backup
stack (`docs/ops/backup-restore.md` §2) and these values must exist before the first dispatch.

**Verify:** `environment production: reviewers=PO, branches=feature/v2, secrets=5, variables=8`.

## 5. Hooks and Vault secrets (after §6, before the app goes live)

1. **Send Email hook** (Auth > Hooks): HTTPS hook to `https://<production-domain>/api/auth/send-email`, the secret shown
   by Supabase goes into Vercel as `SEND_EMAIL_HOOK_SECRET` (`docs/runbooks/email-production.md`).
2. **Custom access token hook** (Auth > Hooks): Postgres function `private.session_age_token_hook` (created by the
   migrations), as in `supabase/config.toml` `[auth.hook.custom_access_token]`.
3. **Vault**, the job runner's URL and bearer (`docs/runbooks/jobs.md` §2). Create both in the dashboard's **Vault UI**
   (Project Settings > Vault > Add new secret): name `jobs_runner_secret` with the production `JOBS_RUNNER_SECRET` value,
   and name `jobs_runner_url` with `https://<production-domain>/api/jobs/run`. Do **not** type the secret into the SQL
   editor: the editor keeps a query history, and a `vault.create_secret('<value>', ...)` statement would sit there in clear.
   Check by name only (SQL editor):

```sql
select name, created_at from vault.secrets where name like 'jobs_runner_%' order by name;   -- expected: 2 rows
```

**Verify** (SQL editor): the scheduler is live with every job active.

```sql
select count(*) as jobs, count(*) filter (where active) as active from cron.job;
select jobname from cron.job order by jobname;   -- compare with docs/runbooks/jobs.md (job names only)
```

## 6. Migrations (approval-gated)

Run the `production-migrate` workflow and approve it: `docs/runbooks/production-migrate.md` §3. The first run applies
every migration to the empty project. Afterwards:

**Verify:** `latest migration: <version>` equal to `app/api/ready/expected-migration.ts` on the deployed commit.

## 7. Bootstrap (once)

After §6, with the admin identity created (`docs/runbooks/platform-admin-bootstrap.md` §1) and the live Standard plan
created in the Razorpay Dashboard in **Live mode** (`docs/runbooks/razorpay-live.md` §2; amount 176882 paise), run
`docs/runbooks/production-bootstrap.sql` from your machine with psql, passing your values as `-v` variables (the command
is at the top of the file). It refuses to run while any value is missing or a placeholder, and does everything in one
transaction: admin row, supplier legal name and GST state (GSTIN later, G7), `public_signup_open = false`, the
production mark (one-way), the live Standard price.

Then confirm the plan id is really a live-mode plan (the database cannot tell test and live plan ids apart: both are
`plan_...`). On your machine, give curl only the key **id**; it then prompts for the key secret (paste it from your password
manager at the prompt), so the secret never sits on the command line, in the shell history or in `ps`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -u "<live key id>" https://api.razorpay.com/v1/plans/<live plan id>
# Enter host password for user '<live key id>':   <- paste the live key secret here
# expected: 200 (a test-mode plan id answers 400 to a live key)
```

Next: the `uat` campaign and its codes, `docs/runbooks/uat-campaign.sql` (see `docs/runbooks/uat.md`).

**Verify:** the bootstrap's own verify row (active_admins 1, environment production, public_signup_open f,
standard_live_prices 1, test_like_plan_ids 0) and `live plan fetch: 200`.

## 8. Reference catalogues (D-3)

The CDCI medicine catalogue and the OPD diagnoses list are loaded by **you**, with the existing scripts pointed at
production from your machine (agents never run `seed:cdci*` or `seed:diagnoses`, and these scripts must never run against
production from an agent session). Use a shell where the production URL and secret key come from your password manager,
not from a file in the repository.

**Verify:**

```sql
select (select count(*) from public.opd_diagnoses) as opd_diagnoses,
       (select count(*) from public.cdci_medicines_search) as cdci_medicines_search;
-- expected: both > 0 (record the two counts)
```

## 9. Vercel production

Project in region `bom1`, Production environment variables per the env schema (`.env.example` lists every name and its
rule; `APP_ENV=production`, `NODE_ENV` is set by Vercel). The build refuses a broken environment (for example an
`rzp_test_` key, the `sink` provider, Mailpit, a loopback URL, `TEST_NOW`, one value in two secrets): a failed build names
the variable, never the value. Skew Protection on; the production domain attached. `API_V1_ENABLED` stays unset (off) unless
a UAT clinic needs the voice-bot API and the vendor DPA is done (PO-ACTIONS step 15). The AI variables
(`AI_ENABLED`, Vertex) are required only if the scribe is switched on at UAT start (decision D4).

## 10. Readiness check

```bash
node scripts/prod/check-readiness.mjs --print     # prints the read-only verify SQL and the /api/ready command
# save the outputs as <dir>/verify.txt and <dir>/ready.json, then:
node scripts/prod/check-readiness.mjs --pasted <dir>
```

Every check must pass (the `security-txt` check passes once PO action 11 replaced the `REPLACE-ME` placeholders in
`public/.well-known/security.txt` and that commit is deployed). Paste the summary lines back.

## Verify block (paste back)

```
project ref / region / plan:            <ref> / ap-south-1 / Free
SSL enforcement / network restrictions: on|not offered / on|not offered
auth checklist applied:                 yes, <date>
public buckets:                         0
environment production:                 reviewers=PO, branches=feature/v2
cron jobs / active:                     <n> / <n>
latest migration:                       <version>
bootstrap verify row:                   <active_admins> | <environment> | <public_signup_open> | <standard_live_prices> | <test_like_plan_ids>
live plan fetch:                        200
catalogues (opd_diagnoses / cdci):      <n> / <n>
check-readiness --pasted:               RESULT line
```
