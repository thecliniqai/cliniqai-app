# V2-13c Platform admin & tenant data lifecycle: execution notes

Executor: Claude (Opus), CTO delegate (PO deadline 6 Dec 2026). Branch `v2/phase-13c-platform-admin` off
`origin/v2/phase-13b-saas-subscriptions` a9f17968 (orchestrator instruction); feature/v2 is merged in (merge, not rebase) once
#43 lands. Lane stack `clinicos13c`, `CLINICOS_LANE_PORT_OFFSET=5000` (api 59321, db 59322), config.toml patched locally with
`git update-index --skip-worktree`. Counts below are copied from tool output.

## Migration numbers

Provisional 000300+ (renumbered above feature/v2's highest at merge, plan order kept): 000300 platform_portal (13C-01),
000301 platform_config_rpcs (13C-02), 000302 tenant_export (13C-03), 000303 tenant_archive_purge (13C-04).

## Executor decisions (one line each)

| # | Decision | Rationale |
|---|---|---|
| E-1 | The portal calls `platform.*` through caller-bound `public.platform_<name>` entries (SECURITY INVOKER, EXECUTE for authenticated only), not by exposing the `platform` schema in the Data API. | 000080/05-RESEARCH keep `platform` out of `[api] schemas` (a hosted setting the PO would have to change); an INVOKER entry runs as the same JWT session, so the actor rule inside still sees a JWT caller and requires the admin row + aal2. pgTAP proves every entry is INVOKER/authenticated-only. |
| E-2 | `platform.whoami()` is the one platform function without the actor rule. | The layout must tell an aal1 admin (MFA page) from a non-admin (404); it answers only the caller's own facts and writes nothing. |
| E-3 | `tenant_list` and `tenant_detail` are audited (`tenant.list`, `tenant.detail`). | Both reveal owner contact data (plan shared rules). |
| E-4 | D-15 by column privilege: `authenticated` loses SELECT on `subscription_events.actor_id` (other columns kept); `tenant_entitlement_overrides` already had no `authenticated` grant. | No owner screen reads either column; nothing to relabel today. |
| E-5 | Portal routes: `app/(platform)/platform/layout.tsx` (admin or 404, noindex, 30-min idle sign-out) and the inner route group `(portal)/layout.tsx` (aal2 + two verified factors, else `/platform/mfa`). | The MFA page must sit under the admin check but outside the two-factor check. |
| E-6 | ESLint gate as a custom rule `clinicos/no-platform-import` (static, re-export, `import()`, `require()`, alias and relative paths), off for tooling. | A `no-restricted-imports` zone would be replaced by the later ADR-0005 zones for the same files (flat-config override); a separate rule cannot be. |
| E-7 | New guard-manifest kind `{ platform: reason }` with its own leg: every clinic role, a user without a clinic and the outsider are refused with no data access but the `platform_whoami` check. | The existing kinds assume a clinic membership or none at all. |
| E-8 | The platform admin's first-factor enrolment reuses the clinic gate `requireRecentAuth("account.mfa_enrol", "sensitive")` (password within 10 minutes) without joining the clinic sensitive/recent-auth lists. | Those lists' specs seed clinic members; the e2e enrols with a fresh password. A second factor needs the aal2 session (GoTrue). |
| E-9 | `set_plan_entitlement` refuses `ai.*` on a non-trial, non-AI plan and `core.*` off (ENTITLEMENT_CHANGE_REFUSED). | PO-21: AI reaches a paying clinic only through an AI product or a per-clinic override. |
| E-10 | `update_settings` keys: lock window, purge horizon, buffer, public signup, supplier GSTIN/state/legal name, SAC. `offer_coupons_enabled` and `billing_whatsapp_enabled` are not columns yet (13b-ii / WhatsApp off, 13B E-33); grace defaults are per plan (`set_plan_terms`). | Closed list over what exists. |
| E-11 | `reset_member_mfa_record` refuses a platform admin's factors and a user without a clinic membership. | The break-glass runbook is the only path for admins (no admin resets another). |
| E-12 | Export parts: `data.zip` (+ `data-NN.zip` when the tables need more than one 25 s step) and `files-NN.zip` per 100 files; the bucket accepts `application/zip` only. | Spike: 200 × 1 MB files gave ~220 MB RSS growth (budget 256 MB) even with a streamed upload; 100 files gave 120 MB. |
| E-13 | Export download gate reuses `requireRecentAuth("dpdp.export", "most-sensitive")` in the route and in a pre-check action that opens the re-auth dialog. | Same rule and level as the DPDP export; the clinic recent-auth list's spec cases are patient-route specific. |
| E-14 | Export tables come from information_schema (every `public` base table with `tenant_id`) minus a reviewed exclusion list (export bookkeeping, CliniQ's own subscription/override/event rows, counters and caches); any column matching secret/hash/token/password is dropped. A test fails when an exclusion names a table that no longer has `tenant_id`. | A new tenant table is exported automatically; secrets never leave. |
| E-15 | The export job is tenant-less (`payload.export_id`). | `claim_jobs` cancels a locked clinic's jobs (R-27); an expired/archived clinic must still export. |

## Forward-fix items

| # | Item | Owner |
|---|---|---|
| FF-1 | Separate rate limit for the portal (SUB §9.2 "separate rate limit"); today the app-wide limits apply. | V2-14 |

## Fails-without proofs

- 13C-01 (High, aal1 admin access): `evidence/fails-without-13C-01-aal1.txt` (pgTAP test 12 red with the aal2 clause removed; restored, PASS).
