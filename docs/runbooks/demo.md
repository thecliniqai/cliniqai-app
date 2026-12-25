# Runbook: demo environment (CLQ-20)

The demo environment is for showing clinicOS to doctors. It holds three **synthetic** General Physician clinics that
look like they have been running for six months, and "today" always has a live front desk. It is separate from staging
(development and testing) and production (real clinics).

Status (2026-12-21): the data generator, the seed and reset script, the guard, the noindex switch, the `demo` app tier
(`APP_ENV=demo`) and the `demo.yml` workflow are in the repo. The demo Vercel project and Supabase project are created
by the PO (§6). Release model (PO decision 2026-12-21): demo, like production, deploys from `main`.

| Decision | Proposed default |
| --- | --- |
| Hosting | a separate Vercel project (own env vars, domain and access), production branch `main` |
| URL | `demo.thecliniqai.com` |
| Database | a separate Supabase project (own auth, storage and keys; no shared data) |
| Reset | daily before opening (about 06:00 IST), plus on demand |
| Specialty | General Physician only (CLQ-18) |

## 1. What gets seeded

| Clinic | Staff (one login each) | Hours | Patients |
| --- | --- | --- | --- |
| Kulkarni Family Clinic (solo, Pune) | owner who practises; receptionist | Mon-Sat 10:00-13:30 and 17:30-21:00, Sun 10:00-13:00 | 280 |
| Arogya Health Centre (multi-doctor, Bengaluru) | owner who practises; 2 doctors; nurse; receptionist; admin | staggered doctor shifts 09:00-21:00, Sun mornings | about 460 |
| Shree Swami Samarth Clinic (small, Nashik, walk-in heavy) | owner who practises; one doctor who is also the admin; one person who is nurse and receptionist (CLQ-19 `roles`) | 08:30-12:30 and 17:00-20:00, Sun 09:00-12:00 | 200 |

Each clinic gets:

- **History, 182 days before today:** appointments and walk-ins on the clinic's slot grid inside each doctor's hours
  (closed on 26 Jan, 1 May, 15 Aug, 2 Oct and 25 Dec), no-shows and cancellations, vitals, consultations with notes,
  a diagnosis and a prescription, bills and payments (cash, UPI, card; some split, a few left part-paid), and follow-ups
  that are attended (the patient came back on the date) or missed.
- **Today:** visits that are done (billed and paid), to bill (signed but not billed, or part-paid), with the doctor,
  waiting (with vitals where the clinic has a nurse), booked and confirmed, and one no-show if the seed runs after that
  booking's time.
- **The next four days:** bookings and confirmations, including the follow-ups the history asked for.

All dates are computed from the day the seed runs (Asia/Kolkata), so the data never goes stale. Every clinic opens on
Sunday mornings, so a demo on any day has a live front desk.

Today's progress does not depend on the time of the run: the earliest third of each doctor's day is done, then come
"to bill", one patient with the doctor, a short queue, and bookings. A reset at night therefore completes morning visits
before their slot time, and a reset late in the evening leaves earlier bookings still "booked" (one per doctor becomes
a no-show once its time has passed). Run the scheduled reset early in the morning (about 06:00 IST) so the board reads
naturally for the working day.

Counts from the local run on 2026-12-14 (seed `clinicos-demo-v1`):

| Clinic | Patients | Visits | Prescriptions | Follow-ups | Invoices | Payments | Today (done / to bill / with doctor / waiting / booked) | Next 4 days |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| solo | 280 | 1,752 | 1,588 | 538 | 1,586 | 1,636 | 6 / 2 / 1 / 2 / 7 | 29 |
| multi | 459 | 3,692 | 3,342 | 1,134 | 3,336 | 3,428 | 13 / 6 / 3 / 6 / 10 (one became a no-show) | 58 |
| small | 200 | 1,841 | 1,698 | 608 | 1,694 | 1,738 | 9 / 4 / 2 / 4 / 7 | 37 |

A full seed (`--reset`) took 128 s on a local stack (live window run one visit at a time).

### Synthetic data rules

- Names are random combinations of common Indian given names and surnames; addresses are generic society and street
  names in real cities. Nothing is copied from a real record.
- Every phone number is in the synthetic range `+91 90000 000xx` (`lib/messaging/synthetic-numbers.ts`), which every
  real messaging provider refuses to send to. A household shares one number, as many Indian families do.
- Every email is in the reserved `.test` domain: staff logins are `<role>@<clinic>.demo.example.test`.
- Diagnoses are free text (no code is invented); medicines are common generics with textbook doses.
- The generator is deterministic: the same `--seed` on the same clinic date gives the same data.

### How the data is written

- **Clinic:** created by the owner with the app's own command (`create_clinic_with_owner`). Profile, staff memberships
  and the comped Standard subscription are written with the service role, as the local and staging seeds do.
- **Patients:** registered through `register_patient`; the registration time is then moved back to the generated date.
- **History:** bulk rows written with the service role while each visit is still open, so every trigger and constraint
  checks them; then the doctor signs each visit with `sign_consultation` and the front desk bills it with
  `collect_payment` (and `record_payment` for a split payment). Invoice and payment times are then moved back to the
  visit's day.
- **Today and the next days:** only real commands, run as the staff member who would do it (book, confirm, walk in,
  check in, record vitals, start, save the draft, change the prescription, add the diagnosis, sign, collect, no-show).

Known limit: a history visit's `signed_at` (and its prescription's) and the audit rows of the sign and billing commands
carry the seed time. The database sets those to `now()` and refuses any other value, by design, so the seed does not
work around it. Visit, invoice and payment dates are historical.

To check the data after a local seed:

```bash
docker exec -i supabase_db_<project_id> psql -U postgres -At < scripts/demo/verify.sql
```

Every line must read 0, except `completed_without_invoice` (the "signed, not billed" visits of today),
`invoices_partial` (part-paid bills), `visits_today` and `multi_role_members` (2).

## 2. Seed and reset

```bash
# local stack (any lane): seed, rebuild, or remove the demo clinics
npm run seed:demo
npm run seed:demo -- --reset
npm run seed:demo -- --wipe-only

# the hosted demo project: only through .github/workflows/demo.yml (§5, §6), which runs
#   npx tsx scripts/seed-demo.ts --first-run --demo-project-ref=<demo ref>   (task seed-first-run, once)
#   npx tsx scripts/seed-demo.ts --reset --demo-project-ref=<demo ref>       (task reset, and daily at 06:00 IST)
```

Options: `--seed=<text>` (default `clinicos-demo-v1`), `--credentials-file=<path outside the repo>`,
`--credentials-only` (write the logins file from `DEMO_PASSWORD_SECRET` and stop; no database call).

Without `--reset` the script refuses when demo clinics already exist. `--reset` deletes the demo clinics and the demo
logins, then seeds again. Only **demo clinics** are deleted: a clinic whose owner's login is in `*.demo.example.test` and all of whose members
are demo logins. If a demo login is a member of any other clinic (including a clinic whose ownership was moved to a demo
login), the wipe stops before deleting anything. The credentials file is checked and written before the wipe, so a bad
path never leaves the demo empty. Never run two seeds at once (the workflow uses one `concurrency` group).

### Logins

Every staff member of every clinic gets a login (11 in total). Passwords are:

1. derived from `DEMO_PASSWORD_SECRET` when it is set (at least 32 characters; HMAC per login, so the passwords stay
   the same across daily resets and marketing's password manager stays valid); otherwise
2. reused from the existing credentials file; otherwise
3. generated.

They are written only to the credentials file, `~/.clinicos-demo/<target>-logins.tsv` by default (mode 600, directory
700). The script refuses a path inside the repository and never prints a password. Share the logins with marketing
through the password manager, never in a ticket, chat or the repo.

## 3. The guard

The script refuses (exit 1, before any database call) unless the target is one of:

- **local:** no `--demo-project-ref`; the checkout's own Supabase stack. Any Supabase URL in the shell must be loopback,
  and the test lane's loopback guard (`assertLocalTestEnv`) runs as for `npm run seed:local`: it also pins the local
  offline providers (`MESSAGING_PROVIDER=dev`, `APP_ENV=test` when unset), so run it from a clean shell.
- **demo:** `--demo-project-ref=<ref>` with `DEMO_SUPABASE_URL` exactly `https://<ref>.supabase.co`, a hosted secret
  key (`DEMO_SECRET_KEY`, `sb_secret_...`) and publishable key (`DEMO_PUBLISHABLE_KEY`). `SUPABASE_PROJECT_REF_STAGING`
  and `SUPABASE_PROJECT_REF_PRODUCTION` must both be set and must differ from the demo ref, and the ref must equal the
  environment's own `DEMO_PROJECT_REF`. Before writing, the script also refuses a database that holds **any clinic that
  is not a demo clinic** (a staging or live production database), and a database with **no demo clinic** unless
  `--first-run` is given (so the scheduled reset cannot seed a fresh, empty project such as a new production database).

On both targets it also refuses when:

- `APP_ENV` is anything but unset, `development`, `test` or `demo` (so `staging` and `production` are refused);
- a live provider is configured: `MESSAGING_PROVIDER` msg91, twilio or gupshup; `EMAIL_PROVIDER` ses or resend;
  a `RAZORPAY_KEY_ID` that is not `rzp_test_...`; or any of `MSG91_AUTH_KEY`, `TWILIO_AUTH_TOKEN`,
  `TWILIO_ACCOUNT_SID`, `GUPSHUP_API_KEY`, `RESEND_API_KEY`, `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`,
  `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` is present, or `RAZORPAY_KEY_SECRET` without a test-mode key id;
- on the demo target, `MESSAGING_PROVIDER` is not explicitly `sink` or `disabled`, or `EMAIL_PROVIDER` is not
  explicitly `disabled` (fail closed: the run must state the demo's offline providers).

After seeding, the script also fails if any demo clinic has WhatsApp or SMS switched on (the seed creates none).
The provider checks cover the seed's own shell; what the demo app sends is decided by its Vercel settings (§4).

Tests: `tests/demo/guard.spec.ts` (every refusal), `tests/demo/generator.spec.ts` (determinism and invariants),
`tests/demo/demo-wipe-db.spec.ts` (the wipe touches demo clinics only).

## 4. Demo environment settings (Vercel project)

The demo app runs with `APP_ENV=demo` (environments plan C1, PO decision D1): the staging tier's fail-closed rules,
plus rules that make it refuse to build or boot if anything could reach a real person or a search engine
(`lib/env.ts` `demoIssues`, tests in `tests/config/env-schema.spec.ts`):

| Variable | Demo value | Enforced by `APP_ENV=demo` |
| --- | --- | --- |
| `APP_ENV` | `demo` | the tier (runs as staging plus the demo rules) |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` | the demo project's | never staging's or production's |
| `NEXT_PUBLIC_APP_URL` | `https://demo.thecliniqai.com` | |
| `MESSAGING_PROVIDER` | `sink` (or `disabled`) | anything else is refused |
| `EMAIL_PROVIDER` | `disabled` | anything else is refused |
| `MSG91_*`, `TWILIO_*`, `GUPSHUP_*`, `RESEND_*`, `SES_*` | not set | any of them set is refused (a later switch cannot find a credential) |
| `BILLING_PROVIDER` | unset, or `razorpay` with `RAZORPAY_KEY_ID=rzp_test_...` only | live keys refused; `fake` stays refused in every deploy tier (its control route is local-only, 13B-08a) |
| `SITE_NOINDEX` | `true` | must be `true` (`X-Robots-Tag: noindex, nofollow, noarchive` and a disallow-all `/robots.txt`) |
| `AI_ENABLED`, `API_V1_ENABLED`, `JOBS_DRILL_ENABLED`, `DIAG_ERROR_ROUTE_ENABLED` | `false` | |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | the Cloudflare widget for `demo.thecliniqai.com` | |
| secrets (`CRON_SECRET`, `JOBS_RUNNER_SECRET`, `SESSION_CONTEXT_SECRET`, `RATE_LIMIT_KEY_SECRET`, `ERROR_INGEST_KEY`, `SEND_EMAIL_HOOK_SECRET`) | the demo's own values | never copied from staging or production |
| (Vercel) branch | `main` | the build refuses `APP_ENV=demo` from any other branch, and any preview deployment |

Observability rows written by the demo app carry the environment `staging` (the demo is the staging tier; its own
database keeps them apart).

In the demo Supabase project: Authentication → User Signups **off** (`node scripts/ci/check-auth-config.mjs --print demo`
lists every demo Auth setting), keep `platform_settings.public_signup_open = false` (a clinic created by a visitor is
"not a demo clinic", and the scheduled reset then refuses to run until it is removed), and leave clinic messaging off.

## 5. Upgrade the demo to a release

Demo, like production, runs a commit of `main` that the PO picks: merges into `main` update staging only, and nothing
reaches demo until the PO does these steps (after a green staging week, D8). The commit needs a **green full run**: the
scheduled Nightly, or Actions → CI → Run workflow → `main`.

1. In Vercel the demo project builds every new `main` commit; with auto-assign of the custom domain off, the old build
   keeps serving `demo.thecliniqai.com`.
2. GitHub → Actions → **Demo** → Run workflow → branch `main`, task `plan` (the default; it changes nothing). The run's
   Summary shows the commit, the pending migrations and the value to type. Then run task `migrate` with that value in
   **confirm** (approve Environment `demo` if GitHub asks). It refuses if `main` moved on (plan again) or the commit has no
   green full run.
3. While `migrate` waits (up to an hour), promote the build of that commit in Vercel. The job passes when
   `/api/health` reports it and `/api/ready` says the schema is current.
4. Run workflow again with task `reset` and the commit in **confirm**, or wait for the 06:00 reset, so the data matches the new schema.
5. Sign in as one login per clinic and look at Today, a patient's history and the billing register.

`reset`, `seed-first-run` and the daily reset build the clinics with the code of the release **demo is running**, not the
newest `main` (`scripts/demo/use-release.mjs`), and only when `/api/ready` says demo's schema is current. They also stop
when demo's database is **newer** than that release: after `migrate`, promote the build first, then reset. The `confirm`
value is still the commit the plan prints (the newest `main`). `reference-data` uses the newest code, so it refuses unless
the plan lists 0 pending migrations.

**A reset that failed half-way.** Start a new run with task `reset`. If it says that demo holds no demo clinic, the old
clinics were already deleted: start task `seed-first-run` instead (it also removes demo logins the reset left behind).
Neither needs a migration first.

This repair works only when demo **already runs** a release that contains it (the change "ci: release hardening after
PR #111"). With an older release, leftover logins can make both tasks refuse. The way out then: `migrate` demo to a commit of
`main` that contains it, promote that build, then `seed-first-run`.

**After a rollback of the demo app** (promoting an older build in Vercel), every reset stops, the daily one too: the
database is newer than that build. Resets work again once a build at least as new as the database is promoted.

**Never re-run a write job; start a new run.** "Re-run jobs" repeats the old run: its old commit, its old workflow file and
the plan it read then. Do not use it for `migrate`, `seed-first-run`, `reset` or `reference-data`, not even after a
failure half-way: the workflow refuses a re-run. Start again with task `plan`.

**Before the repository goes private: delete the existing Demo and Production workflow runs** (Actions → Demo, then Production →
the run's `…` menu → Delete workflow run). Re-running an old run uses the old file without the new checks, and nobody has to
approve it any more. The Environments stay as they are.

If a release needs a new demo setting, add it to §4 in the same change.

## 6. What the PO does when the demo environment is created

1. Supabase (admin@thecliniqai.com, its own Free organisation `clinicos-demo`, billing email = ops inbox): project
   `clinicos-demo` in Mumbai. Note its ref (not a secret). Signups off (§4).
2. Vercel (team): project `clinicos-demo`, production branch `main`, functions `bom1`, previews off, auto-assign of the
   custom domain off, the variables of §4 (Production scope only), domain `demo.thecliniqai.com` (Cloudflare CNAME, DNS
   only).
3. GitHub repository variables `SUPABASE_PROJECT_REF_STAGING`, `SUPABASE_PROJECT_REF_PRODUCTION`,
   `SUPABASE_PROJECT_REF_DEMO` (create or reserve the production project first, so its ref is real), and
   `DEMO_RESET_ENABLED` (leave unset until step 6). Three Environments (the old single `demo` with a reviewer could not
   serve a daily cron):

| Environment | Protection | Secrets | Variables |
| --- | --- | --- | --- |
| `demo` | required reviewer: the PO (public repository only); deployment branches: `main` only | `DEMO_DB_URL` (owner Session pooler URL), `DEMO_SECRET_KEY`, `DEMO_PASSWORD_SECRET` (`openssl rand -hex 32`), `DEMO_DB_URL_RO` | `DEMO_ORIGIN` (`https://demo.thecliniqai.com`), `DEMO_PUBLISHABLE_KEY` |
| `demo-readonly` | no reviewer; deployment branches: `main` only | `DEMO_DB_URL_RO` (user `clinicos_drift_ro.<ref>`) | none |
| `demo-reset` (create it, with its branch rule, before the first use) | **no** reviewer (the 06:00 schedule cannot wait for a click); deployment branches: `main` (and `feature/v2` until `staging.md` §14 is done; schedules run on the default branch) | `DEMO_SECRET_KEY`, `DEMO_PASSWORD_SECRET`, `DEMO_DB_URL_RO` (never the owner URL) | `DEMO_ORIGIN`, `DEMO_PUBLISHABLE_KEY` |

4. First migration: Run workflow, task `plan`, then task `migrate` with the value in `confirm`, both with `first_run`
   ticked (`docs/runbooks/production-migrate.md` §4 works the
   same way: `migrate` refuses unless the database is empty). Then create the read-only role (block 4 of
   `docs/runbooks/production-bootstrap.sql`, in the **demo** SQL editor) and store `DEMO_DB_URL_RO`. The first run
   skips the release wait. If it fails midway, create the role, store `DEMO_DB_URL_RO` and start a new run without
   `first_run`: task `plan`, then `migrate`.
5. Vault and hooks as for production (`docs/runbooks/production-setup.md` §4 steps 1-3, with the demo origin and
   `--print demo`); task `reference-data` (with `confirm`).
6. Promote the build in Vercel first (`https://demo.<domain>/api/ready` must answer `ready`), then task `seed-first-run`
   (with `confirm`), check §5 step 5, then set the repository variable `DEMO_RESET_ENABLED` = `true`. Set it only when demo
   is migrated to, and runs, a release that contains the half-way repair (§5).
   For the password manager, write the same logins on a trusted machine without touching any database:
   `DEMO_PASSWORD_SECRET=<the secret> npx tsx scripts/seed-demo.ts --credentials-only --demo-project-ref=<ref>`.
   Share the logins with marketing through the password manager only.

## 7. The daily reset and its alert

`demo.yml` job `scheduled-reset` runs at 06:00 IST (`30 0 * * *` UTC) in Environment `demo-reset` while
`DEMO_RESET_ENABLED` is `true`. The job checks out `main` and then **the commit demo is running** (`release` in the demo's
`/api/health`, which must be a commit of `main`): `main` moves with every merge, and a reset with code newer than demo's
schema could delete the clinics and fail to rebuild them. Without `DEMO_ORIGIN`, a valid release and a current schema
(`/api/ready`), or with a database newer than that release, it stops before the reset. It
needs no `confirm` and no green run: it repeats code demo already runs. The daily writes also keep the free project from pausing, on top of the per-minute `jobs-kick` pg_cron call.

After each reset `scripts/demo/quota-check.mjs` reads the database size with the read-only role and fails the run at
70 % of the Free plan's 500 MB (warning at 60 %). Demo has email off, so the in-app quota email cannot reach anyone:
instead a failed scheduled run opens (or comments on) the GitHub issue **"Demo reset failing"** (`demo-alert.yml`),
which GitHub emails to watchers. On a failure: open the run, read the failing step, fix the cause (a foreign clinic in
the database, a guard refusal, the size), then Run workflow → task `reset`.

**The default branch must be `main` or `feature/v2`.** Schedules run on the default branch and `scheduled-reset` accepts
only those two; Environment `demo-reset` must allow the one in use (`staging.md` §14). With any other default branch every
scheduled run is skipped silently (a skipped job raises no alert).

Runs share one concurrency group (`demo`), so a reset never overlaps a migration or a seed. They wait in a queue
(`queue: max`), so a later run never replaces a waiting one. A cancelled scheduled run does not open the alert issue.

The quota check reads only the database size (the read-only role has no grant on `ops.quota_snapshot()`); Storage use
on demo is not watched (the demo stores no uploads).

**Known limit (security review, for a PO decision).** The scheduled job's YAML comes from the default branch (its
scripts from the release demo runs), and `demo-reset` has no reviewer, so a change merged there could make that job
send `DEMO_SECRET_KEY` and `DEMO_PASSWORD_SECRET` elsewhere. The impact is the demo project only (synthetic data; the
logins). Removing it means moving the daily reset off GitHub (a cron route on the demo deployment,
or `pg_cron` in the demo database). Until then, `DEMO_RESET_ENABLED` can stay unset and the PO resets by hand (task
`reset`).

The target guard refuses a `DEMO_DB_URL_RO` (or any `*_RO`) that does not connect as `clinicos_drift_ro`, and the seed
refuses on a runner any ref but `main`, except this scheduled reset.

The policy check refuses `demo-reset` in any other workflow, in a job not bound to the schedule, with a checkout of
anything but `refs/heads/main`, or with a write database URL; and any reset without the release step.
