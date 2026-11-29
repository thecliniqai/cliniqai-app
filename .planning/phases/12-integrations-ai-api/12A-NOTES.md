# V2-12A execution notes

Executor: Claude (CTO delegate, PO deadline 6 Dec 2026). Branch `v2/phase-12a-api-messaging` off `feature/v2` 29551811 +
`v2/phase-12-plans` (the plan). PO rulings applied: C-1 = Resend through UAT, SES after go-live (PO 13 Nov, overrides the
planner's SES-now recommendation); C-2 and C-3 accepted as recommended.

## Local stack: a second, parallel Supabase stack (worked)

V2-11 runs at the same time in the main checkout on the default stack (54321/54322, e2e 3100). This lane ran its own stack
from its git worktree:

- `supabase/config.toml` (local only, `git update-index --skip-worktree`): `project_id = "clinicos12a"`, every port +1000
  (`[api] 55321`, `[db] 55322` + `shadow_port 55320`, `[studio] 55323`, `[inbucket] 55324`, `[analytics] 55327`,
  `[db.pooler] 55329`). `npx supabase start -x studio,edge-runtime,logflare,vector,imgproxy,supavisor` from the worktree
  starts containers named `supabase_*_clinicos12a`; `db reset --local`, `stop`, `gen types --local`, the schema snapshot
  (`docker exec supabase_db_<project_id>`) and `stack:recycle` all follow the project id.
- Test lanes: every Vitest/pgTAP/Playwright command is prefixed with
  `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321 SUPABASE_URL=http://127.0.0.1:55321 MAILPIT_API_URL=http://127.0.0.1:55324`
  (the loader fills only unset names, so the shell wins and the loopback guard still checks it); the run lock is keyed on
  host+port, so the two lanes never block each other.
- Hard-coded constants patched locally (skip-worktree, never committed): `tests/setup/test-env.ts`
  (`LOCAL_MAILPIT_API_URL` 55324, `E2E_PWNED_RANGE_PORT` 4101, `E2E_TURNSTILE_VERIFY_PORT` 4102) and
  `tests/e2e/support/app-env.ts` (`E2E_PORT` 4100, `LOCAL_SUPABASE_URL` 55321).
- Memory: the VM (31 GB) ran both stacks with room to spare.
- Forward-fix (small, later lane): make those four constants read an env override so a second lane needs no local patch.

## 12A-01 zod 4, Dependabot, audit

- zod 3.25.76 -> exact pin `4.6.7` (latest at install). `npm install zod@4` hung (arborist, 100% CPU for 12 min) on the
  AI SDK v4 peer range `zod ^3`; resolved with `overrides` pinning `zod` to `$zod` for `ai` and the five `@ai-sdk/*`
  packages (removed with them in 12B-01). The AI path is off (`AI_ENABLED` false) and mocked in every lane.
- Breaking edges met in this codebase (tracer = `npm run typecheck`, 22 errors):
  - `z.string().uuid()` is strict RFC 9562 in zod 4 (version/variant nibbles): synthetic ids such as
    `00000000-0000-0000-0000-000000000001` would be refused. Decision: every `.uuid(` -> `.guid(` (zod 3's shape rule; no
    behaviour change). 139 sites, mechanical.
  - `z.record(v)` -> `z.record(z.string(), v)` (5 sites).
  - `errorMap: () => ({ message })` and `required_error`/`invalid_type_error` -> `{ error: "..." }` (5 sites).
  - `error.errors` -> `error.issues` (1 site).
  - `lib/env.ts` shape error map -> `z.core.$ZodErrorMap` with the zod 4 issue codes (`invalid_value`, `invalid_format`,
    `issue.input`); messages unchanged and value-free.
  - A transform after `.optional()` no longer keeps the key optional in the output type: `optionalGstin`,
    `optionalIndianPhone` end in an outer `.optional()` (same runtime result: undefined stays undefined).
  - `ZodIssue.path` is `PropertyKey[]` (symbols): `toFieldErrors` and `check-ops-report` stringify.
- Proof: `tests/errors/zod4-mapping.spec.ts` (10 representative invalid inputs: first message + field path equal to the
  zod 3 output, which is one of our own fixed strings in each case; plus the guid and optional-helper cases and the
  value-free env messages).
- Audit: `npm audit --omit=dev` -> 1 high (jsondiffpatch GHSA-j4fx-xxwh-2485 via `ai@4`), allow-listed until 2026-12-06
  (owner 12B-01, which replaces the AI SDK); the zod 3 waiver GHSA-mrhx-c7xc-m3w5 is removed (fixed). `node
  scripts/ci/audit-gate.mjs`: PASS.
- `.github/dependabot.yml`: npm weekly (Monday IST), minor+patch grouped, majors one PR each; GitHub Actions monthly;
  target `feature/v2`.
- Full `npx vitest run --retry=0` once on zod 4 (second stack): 8853 passed, 12 failed in 8 files, none zod-related:
  `readiness-probe-db` (12A-02's migration file appeared mid-run), `diagnostics-script` / `hosted-dump-diff` /
  `backup-roundtrip-db` / `restore-guards` (local tooling: the default container name/port and the `age` binary, absent
  on this lane), `e2e-app-env` (asserts the 3100/54321 constants this lane patches locally), `auth-config-applied` /
  `password-auth` (GoTrue mail to this lane's Mailpit). CI runs the whole suite on the default ports and is the authority.
  `tests/errors/zod4-mapping.spec.ts` 13/13 and `tests/config/env-schema.spec.ts` 289/289 pass. typecheck 0 errors,
  eslint 0 errors.

## 12A-02 Postgres rate limiter and idempotency keys (000160_rate_limits_idempotency)

Decisions (one line each):
- Closed-list form: callers pass the policy name only (`public.rate_limit_hit(p_policy, p_key DEFAULT NULL)`); window and limit
  come from `private.rate_limit_policies()` (the plan's `(bucket, key, window_s, limit)` signature would let a caller pick its own limit).
- Keys of `user` and `tenant` policies are derived in SQL (`auth.uid()`, `authz.full_tenant_ids()`) and a caller key is refused:
  with a caller-supplied key any member could fill another user's bucket (targeted denial of service).
- `ip` keys are accepted only in IPv4/IPv6/`unknown` shape (64 chars max) so the public function is no general-purpose write path.
- Internal policies (`api.key`, `api.tenant`) are refused by the public function; `private.rate_limit_hit_key` (no API grant) serves
  every policy for the 12A-05 definer API RPCs.
- Policy names: `api.key` 120/min, `api.tenant` 600/min, `ai.user` 10/min, `ai.tenant` 60/min, `search.patients` /
  `search.medicines` / `search.terminology` 120/min each, `public.token_ip` 30/min, `invite.tenant` 20/hour,
  `session.status` 60/min, `palette.user` 60/min. One bucket per search surface (diagnoses + substances share
  `search.terminology`) so a doctor typing in the Rx and diagnosis typeaheads does not starve one from the other; the
  status poll and the palette have separate buckets so palette typing never makes the poll answer 429.
- Fixed windows aligned to the epoch; the key is stored as `sha256(bucket || LF || key)` (no pepper: rows live at most a day, and
  anyone who can read the table can read a pepper too; IPv4 hashes are brute-forceable, accepted for 1-day rows).
- No extra index on `window_start` / `created_at`: the daily `ops.cleanup()` scan of small, 1-day tables is cheaper than an index
  write on every hit.
- Fail mode when the limiter call fails: `open` (with a `ratelimit.unavailable` warning) for the staff searches, the palette and the
  status poll (behind a session and a permission; a DB hiccup must not block the clinic's day), `closed` for the public token
  routes, invitations and AI (anonymous, or sends/costs something). Fail-closed answers as limited (Retry-After 60).
- Public token pages (`/r/<token>`, `/reschedule/<token>`, `/reports/view`) are limited in `proxy.ts` (only the proxy can answer
  a page with a real 429 + `Retry-After`; a page component cannot set its status), before any session work, by raw or normalised
  path; their API routes count in the same `public.token_ip` bucket inside the handlers (before the token is read). The 429
  page is a fixed self-contained HTML document (no token, clinic or patient detail).
- Client address: first `x-forwarded-for` entry, then `x-real-ip` (Vercel sets both and overwrites client values); anything not
  address-shaped is `unknown` (one shared bucket, still limited). Residual: off Vercel the header is client-controlled.
- `/api/session-status` keeps its three Supabase calls (latency ceiling `bg.session-status`: 3 calls, depth 3): the hit and the
  access-level read are one RPC, `public.session_status_check(p_tenant)` (authenticated; answers exactly what
  `my_tenant_access` answers plus `allowed`/`reset_at`). A 429 there is "unknown" to the client (never a sign-out).
- The invitation limit covers both sends (`inviteStaff` and `resendInvite`), counted after the permission check, before any
  write; its message names the hour ("This clinic has sent too many invitations in the last hour. Try again later.").
- The palette action answers `{ ok: false }` over its limit (the group stays empty), like any other refusal.
- `lib/api/rate-limiter.ts` (in-memory, per instance) stays: the old `/api/v1` routes still import it; deleted in 12A-05 with
  those routes (API v1 is limited inside its RPCs there).
- Idempotency: `(principal, key)` primary key, 24 h; claim = NULL (fresh) / stored `{status, response, replayed}` / IDEMPOTENCY_MISMATCH
  (another hash, or a claim still open); a key older than 24 h is freed at claim time even before cleanup; complete never overwrites.
  An open claim found after waiting is IDEMPOTENCY_MISMATCH (as `private.command_claim`), not a new code.
- Two-instance proof uses `search.patients` (limit 120, 2 x 70 parallel hits -> exactly 120) instead of a test-only policy, so the
  closed list holds production policies only.
- Test isolation: Vitest calls of the public token routes send a fresh synthetic RFC 3849 address per request
  (`tests/helpers/rate-limit.ts` `publicTokenRequest`; the guard engine likewise), so no file shares a bucket.
- Guard manifest: route rows gain `rateLimit`; actions (string guards) use `ACTION_RATE_LIMITS`; `D14_RATE_LIMITED_ROUTES` /
  `D14_RATE_LIMITED_ACTIONS` are the D-14 list. `tests/security/rate-limit-guard.spec.ts` fails a listed surface without its
  policy and proves each one answers 429 / refuses with its bucket filled (and not with it cleared).
- Log event is `ratelimit.unavailable` (the logger's event pattern allows no `_` in the first segment; `rate_limit.*` would be
  written as `log.invalid_event`, caught by tests/rate-limit/limit.spec.ts).
- Guard world: `tests/security/guard-actions.spec.ts` empties tenant A's `invite.tenant` bucket before each leg (its legs send more
  than 20 invitations an hour from one clinic); the limit itself is proved in rate-limit-guard.spec.ts.

Fails-without (High: limiter bypass with parallel instances), local DB only: `private.rate_limit_hit_key` replaced (psql
`CREATE OR REPLACE`) by read-then-write (`SELECT count`, then `INSERT ... ON CONFLICT DO NOTHING` or `UPDATE SET count = read + 1`,
with a 5 ms `pg_sleep` between read and write to widen the race window) -> `tests/rate-limit/two-instances-db.spec.ts`:
`× 2 x 70 parallel hits at a limit of 120: exactly 120 allowed — expected [...] to have a length of 120 but got 140`. Restored with
`supabase db reset --local`; the test passes again (exactly 120 allowed, 20 refused, one window).

Runs (local stack clinicos12a, --retry=0): full pgTAP lane 89 files / 10310 tests PASS (gate PASS, floor 10310); new Vitest specs
37/37; affected suites (tests/api, security, rate-limit, auth, patients, terminology, scheduling, staff, integration/auth, pwa,
observability, messaging, jobs + touched files) 4462 tests: all pass after the fixes except 7 tests in
tests/integration/auth/{password-auth,auth-config-applied}.spec.ts, which fail identically in the orchestrator's baseline run
before this change (Mailpit/GoTrue in this lane).
