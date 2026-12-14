# Runbook: demo environment (CLQ-20)

The demo environment is for showing clinicOS to doctors. It holds three **synthetic** General Physician clinics that
look like they have been running for six months, and "today" always has a live front desk. It is separate from staging
(development and testing) and production (real clinics).

Status (2026-12-14): the data generator, the seed and reset script, the guard and the noindex switch are in the repo
and tested on a local stack. The demo Vercel project and Supabase project do not exist yet: §6 lists what the PO does
when they are created. The proposed defaults below may still change.

| Decision | Proposed default |
| --- | --- |
| Hosting | a separate Vercel project (own env vars, domain and access; pinned to a release) |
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

# the hosted demo project (only from the demo GitHub Environment, see §6)
npx tsx scripts/seed-demo.ts --first-run --demo-project-ref=<demo ref>   # once, on the new empty demo database
npx tsx scripts/seed-demo.ts --reset --demo-project-ref=<demo ref>       # every reset after that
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

The demo app runs with the `staging` tier's fail-closed rules (there is no separate `demo` tier) and offline providers:

| Variable | Demo value | Why |
| --- | --- | --- |
| `APP_ENV` | `staging` | fail-closed deploy rules; test-mode Razorpay keys only |
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` | the demo project's | never staging's or production's |
| `NEXT_PUBLIC_APP_URL` | `https://demo.thecliniqai.com` | |
| `MESSAGING_PROVIDER` | `sink` | the queue and runner work, nothing is sent (the numbers are synthetic as well) |
| `EMAIL_PROVIDER` | `disabled` | no auth or alert email; demo logins are created with passwords |
| `BILLING_PROVIDER` | `fake`, or `razorpay` with `RAZORPAY_KEY_ID=rzp_test_...` only | no real money; the demo clinics are comped and never reach checkout |
| `SITE_NOINDEX` | `true` | `X-Robots-Tag: noindex, nofollow, noarchive` on every response and a disallow-all `/robots.txt` (a crawler that obeys robots.txt never fetches a page, so a URL linked from elsewhere can still appear as a bare link; nothing of the page is indexed) |
| `AI_ENABLED`, `AI_PROVIDER`, Vertex variables | as staging, or off | AI sees only the synthetic data |
| secrets (`CRON_SECRET`, `JOBS_RUNNER_SECRET`, `SESSION_CONTEXT_SECRET`, `RATE_LIMIT_KEY_SECRET`, `ERROR_INGEST_KEY`, ...) | the demo's own values | never copied from staging or production |

In the demo Supabase project: keep `platform_settings.public_signup_open = false` (a clinic created by a visitor is
"not a demo clinic", and the scheduled reset then refuses to run until it is removed), and leave clinic messaging off.

## 5. Upgrade the demo to a release

The demo runs a chosen, tested release, never every commit.

1. Pick the release: a `feature/v2` (later `main`) commit whose CI is green and that staging has run.
2. Apply that release's migrations to the demo database the same way as staging (`supabase db push` from a workflow in
   the `demo` GitHub Environment, after a dry run; see `docs/runbooks/staging.md` §6). Migrations before code.
3. Deploy the same commit to the demo Vercel project (promote a preview of that commit, or deploy it from the CLI).
4. Run the reset (`--reset`), so the data matches the new schema and today's date.
5. Sign in as one login per clinic and look at Today, a patient's history and the billing register.

If a release needs a new demo setting, add it to §4 in the same change.

## 6. What the PO does when the demo environment is created

1. Create the demo Supabase project (region as staging) and note its ref. Keep signup closed (§4).
2. Create the demo Vercel project, connect the repo, set the variables of §4, attach `demo.thecliniqai.com`, and turn
   off automatic production deploys from branches (deploy only chosen releases).
3. Create a GitHub Environment `demo` with required reviewers, holding `DEMO_SUPABASE_URL`, `DEMO_SECRET_KEY`,
   `DEMO_PUBLISHABLE_KEY`, `DEMO_PASSWORD_SECRET` (`openssl rand -hex 32`), the demo database URL for migrations, and
   the variables `SUPABASE_PROJECT_REF_STAGING`, `SUPABASE_PROJECT_REF_PRODUCTION` (create or reserve the production
   project first, so this is its real ref), `DEMO_PROJECT_REF`.
4. Ask Claude to add the `demo.yml` workflow (one `concurrency` group): migrations on demand (§5), and the reset daily
   (cron, about 06:00 IST, see §1) and on demand, running `scripts/seed-demo.ts --reset --demo-project-ref=$DEMO_PROJECT_REF` with
   `MESSAGING_PROVIDER=sink EMAIL_PROVIDER=disabled`. The workflow uploads nothing; the credentials file stays on the
   runner and is discarded with it.
   For the password manager, write the same logins on a trusted machine without touching any database:
   `DEMO_PASSWORD_SECRET=<the secret> npx tsx scripts/seed-demo.ts --credentials-only --demo-project-ref=<ref>`.
5. Run the first migration and the first seed (`--first-run`), check §5 step 5, and share the logins with marketing.
6. Decide who owns keeping the demo on the latest release (CLQ-20 open question).
