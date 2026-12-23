/**
 * P0-13 guard manifest (V2-02 plan 02-02, T-05; ADR-0005 Verification 3). Security-sensitive: CODEOWNERS-listed.
 *
 * Every `"use server"` export and every exported HTTP method of every route handler has exactly one entry here, and
 * tests/security/guard-actions.spec.ts / guard-routes.spec.ts fail when the inventory
 * (scripts/inventory-server-actions.ts) and this file disagree in either direction: a new action or route without an
 * entry fails with its name, and an entry for something that no longer exists fails as stale.
 *
 * Actions (`"file#export"`):
 *   - a `Permission`: the permission the action's guard checks. The inventory's static guard must name the same one,
 *     every role lacking it is denied before any data access, and the least-privileged role holding it cannot reach
 *     tenant B's rows with B's ids.
 *   - `{ member: reason }`: membership-only (`resolveServiceContext()` with no permission, F4). A signed-in user with
 *     no membership is denied; the cross-tenant leg runs as the least-privileged role (receptionist).
 *   - `{ authenticated: reason }`: deliberately callable by a signed-in user with no membership (onboarding,
 *     invitation acceptance). Only the unauthenticated and cross-tenant legs apply.
 *   - `{ self: reason }` (03-12a): acts only on the signed-in caller's own auth account (change password, reset
 *     completion), with or without a clinic membership. No tenant data and no static membership guard: the action
 *     authenticates from the cookie session itself. Legs: unauthenticated; cross-tenant (as the outsider); and the
 *     `self` leg: the input names no user, tenant or row (password fields only) and a signed-in call with forged ids
 *     touches nothing but `auth` and returns nothing of tenant B.
 *   - `{ publicToken: reason }` (V2-05 05-07b): callable WITHOUT a session by design; a single-use token in the input
 *     is the authorisation (invite acceptance by a new invitee). No static guard call. Legs: unauthenticated (a forged
 *     token is refused with no request-client data access; any fixed message), cross-tenant (as the outsider), and
 *     the `publicToken` leg (signed out, signed in, every forged token refused, nothing written).
 *
 *   - `{ platform: reason }` (V2-13c 13C-01): a platform admin portal action (`features/platform/**`). The caller is read from the
 *     cookie session and must be an active platform admin (`platform.whoami()`; the `platform.*` RPC behind a write checks the
 *     admin row and aal2 again). Legs: unauthenticated; the platform leg (every clinic role of the world, a user with no clinic
 *     and the outsider are refused, with no data access but the `platform_whoami` check); cross-tenant (as the outsider).
 * Routes (`"file#METHOD"`), by category (see `RouteGuard`). Adding an entry is a security decision: say why in the
 * PR and get the adversarial second review (CLAUDE.md DoD 6).
 */
import type { Permission } from "@/lib/permissions";
import type { AppRateLimitPolicyName } from "@/lib/rate-limit/policies";

export type ActionGuard =
  | Permission
  | { member: string }
  | { authenticated: string }
  | { self: string }
  | { publicToken: string }
  | { platform: string };

/** Which of tenant B's seeded rows a session route's `[id]` gets in the cross-tenant leg. */
export type BResource = "invoice" | "patient" | "visit";

export type RouteGuardKind =
  /** Cookie session + permission: no session 401, lacking role 403, no membership refused, B's id 404. */
  | { kind: "session"; permission: Permission; resource: BResource }
  /**
   * Public token link (P0-04, ADR-0005 D3), no session by design: a random well-formed token and a token of the
   * wrong type answer 404, a malformed one 400; the body carries no ids.
   */
  | { kind: "public-token"; token: "path" | "query"; wrongType: "appointment" | "patient_document" }
  /** Inbound provider webhook (P0-03): missing/wrong `x-webhook-secret` 401, unknown provider or method 404. */
  | { kind: "webhook-secret"; acceptsPost: boolean }
  /**
   * V2-13b 13B-01 (T-13B-01): the Razorpay webhook, no session by design: RAZORPAY_WEBHOOK_SECRET unset 503; no or malformed
   * `x-razorpay-event-id`, no, wrong or other-secret `x-razorpay-signature` 400; nothing written, no request-client access.
   */
  | { kind: "razorpay-webhook" }
  /**
   * V2-13b 13B-01 (D-2, T-13B-05): a dev-only control route that exists only with BILLING_PROVIDER=fake in a local tier with the
   * test clock compiled in; otherwise a plain 404 with an empty body for every caller, signed in or not.
   */
  | { kind: "dev-only" }
  /** Cron trigger: CRON_SECRET unset 401, wrong or missing bearer 401 (RL-23: the compare itself is V2-04's). */
  | { kind: "cron-secret" }
  /**
   * V2-04 04-02 (RL-23, R-18, R-49): the job runner. `POST`: JOBS_RUNNER_SECRET unset 401, no header 401, wrong bearer
   * 401, different-length bearer 401, the raw secret 401, another secret's token 401, a stale token 401, a scheme-less
   * token 401, a signed-in member's session 401, all before any data access; the control with a valid token 200 with
   * counts only. Every other method (`post: false`) 405 with `Allow: POST`,
   * with or without the bearer.
   */
  | { kind: "runner-secret"; post: boolean }
  /**
   * Standard Webhooks signed call (03-11b: the Supabase Auth Send Email hook): secret unset, no signature headers, a
   * wrong signature, another secret's signature and a stale timestamp all answer 401 and send nothing.
   */
  | { kind: "webhook-signature" }
  /**
   * Session-ending form POST (03-12b, T-03-13): a cross-origin, cross-site, `Origin: null` or signal-less call 403 and
   * an unknown `scope` 400, all without calling `auth.signOut` (the caller's session still works); signed out it is
   * 303 → `/login` with `Clear-Site-Data: "cache"`. No data access in any leg. GET is not exported (Next answers 405).
   */
  | { kind: "signout" }
  /** `/api/v1` (PO-16, AR2-H2): switch off → 404 at the handler; switch on and no key → 401 (or the public docs). */
  | { kind: "api-v1"; key: boolean }
  /**
   * Public PWA asset (V2-06 06-09a `/sw.js`; 06-09b): no session by design, PHI-free and the same for every caller. An
   * anonymous GET answers 200 with `contentType`, no request-client data access, no `Set-Cookie`, no ids and nothing of
   * tenant B; a signed-in member gets the byte-identical body (nothing personalised) with no data access either.
   */
  | { kind: "public-asset"; contentType: string }
  /**
   * V2-06 06-06 (PWA §3.7, §6.6; R-16, R-21): the PWA's session and access poll. No session 401, no membership 403,
   * both with no data access beyond the membership lookup; a member 200 whose JSON keys are a subset of `keys`;
   * `no-store` on every answer; a forged `?tenant=` (tenant B's id) changes nothing and nothing of B comes back.
   */
  | { kind: "session-status"; keys: readonly string[] }
  /**
   * V2-08 08-02 (T-08-02): the patient typeahead `GET /api/patients/search?q=`. No session 401, a role lacking `permission`
   * 403 and a signed-in user with no membership refused, all before any data access beyond the membership lookup; a member
   * with the permission searching tenant B's synthetic patient by name and by mobile number gets 200 with an empty list and
   * nothing of B; searching tenant A's own patient answers 200 with `no-store`, the patient listed with exactly `keys` and
   * neither the full mobile number nor any field outside the projection.
   */
  | { kind: "session-search"; permission: Permission; keys: readonly string[] }
  /**
   * V2-09e 09E-03 (T-09E-02, T-09E-04): Today's board for the client data layer `GET /api/today/board?mode=`. The denial legs of session(P) (no session 401,
   * a role lacking `permission` 403, no membership refused); a member with the permission answers 200 with `no-store` and a body whose top-level keys are
   * exactly `keys`; a forged `?tenant=` (tenant B's id) changes nothing and nothing of tenant B is in the response.
   */
  | {
      kind: "session-board";
      permission: Permission;
      keys: readonly string[];
      /** V2-09e 09E-12: the route reads a range of clinic dates; every allowed call asks for the current week (`?from&to`, Asia/Kolkata). */
      currentWeek?: true;
    }
  /**
   * V2-09b 09B-04a (T-09B-06): the diagnosis typeahead `GET /api/terminology/diagnoses?q=`. The denial legs of session(P) (no session 401, a role
   * lacking `permission` 403, no membership refused); a member with the permission searching a catalogue row answers 200 with `no-store` and rows with
   * exactly `keys`, nothing of tenant B in the response, and a hostile query (SQL text, array syntax, a NUL, wildcards) is data (200, never a 500).
   */
  | { kind: "session-diagnosis-search"; permission: Permission; keys: readonly string[] }
  /**
   * V2-09c 09C-01 (T-09C-03): the Rx medicine typeahead `GET /api/prescriptions/medicines?q=`. The denial legs of session(P) (no session 401, a role lacking
   * `permission` 403, no membership refused); a member with the permission searching a catalogue row answers 200 with `no-store` and rows with exactly `keys`,
   * the catalogue row carries no dosage, timing or duration, nothing of tenant B is in the response, and a hostile query (SQL text, array syntax, a NUL,
   * wildcards, tsquery syntax) is data (200, never a 500).
   */
  | { kind: "session-medicine-search"; permission: Permission; keys: readonly string[] }
  /**
   * V2-09c 09C-02 (T-09C-03): the allergy editor's substance typeahead `GET /api/terminology/substances?q=`. The denial legs of session(P); a member with the
   * permission searching a synthetic substance answers 200 with `no-store` and rows with exactly `keys`, nothing of tenant B, and hostile queries are data.
   */
  | { kind: "session-substance-search"; permission: Permission; keys: readonly string[] }
  /**
   * V2-10 10-05 (T-10-04, T-10-06): a CSV export of the session's clinic `GET /api/billing/collections/csv?from=&to=…`. The denial legs of session(P); the
   * least-privileged holder of the permission answers 200 `text/csv` with `Cache-Control: private, no-store` and nothing of tenant B, also when the query
   * names tenant B (`tenant`, `tenantId`: not filters); a locked clinic 403.
   */
  | { kind: "session-csv"; permission: Permission }
  /**
   * V2-09e 09E-02 (T-09E-14, T-09E-15): the real-user timing ingest `POST /api/rum`. A cross-origin call 403 before any session work; no session 401; a
   * signed-in user with no membership 403 (membership lookup only); a member's valid batch answers 204 with `no-store`, no body and no cookie, and its only
   * data access is the one `ops_ingest_rum` call; a body naming a tenant or any other key (a forged `tenantId`, a uuid as the screen), a malformed one and an
   * oversize one are refused (400, 413) before any data access. Nothing of tenant B is answered and no tenant table row is written.
   */
  | { kind: "rum-ingest" }
  /**
   * V2-14 F-1: the CSP violation report endpoint `POST /api/csp-report`, anonymous by design (the browser posts reports). A
   * wrong content type 415, an oversize body 413 (declared or read), a malformed or unknown-format body 400, all with a
   * fixed body that echoes nothing, no request-client data access and nothing stored; a valid report (either format) 204
   * with no body, `no-store` and no cookie, also when sent with a member's session (no session is read); counted per
   * client address in its own key space of `public.token_ip` (tests/security/csp-report-route.spec.ts: the stored row
   * carries no query or path, the 31st report in the window is refused and stores nothing).
   */
  | { kind: "csp-report" }
  /**
   * V2-09e 09E-04 (T-09E-05): the live state `GET /api/live/state`. No session 401; a signed-in user with no membership 403 (membership lookup only); any
   * active member of the clinic, whatever the role, answers 200 with `no-store` and a body of exactly `versions` (the four domains, numbers) and `access`;
   * a forged `?tenant=` / `?tenantId=` naming tenant B changes nothing and nothing of tenant B is in the response; its only data access beyond the
   * membership lookup is the one `clinic_live_state` call.
   */
  | { kind: "live-state"; keys: readonly string[]; domains: readonly string[] }
  /**
   * V2-09e 09E-13 (R-13, T-09E-10): the session bootstrap `GET /api/session/bootstrap`. No session 401 and no membership 403 (membership lookup only); a
   * locked clinic 403 `SUBSCRIPTION_LOCKED`; every role of the clinic answers 200 with `no-store`, no cookie, a body of exactly `keys` whose `role` is the
   * caller's own and whose nested objects hold exactly the allow-listed keys (`nested`), and no key anywhere that names a fee, price, invoice, payment,
   * subscription, access level, entitlement or permission; the only data access beyond the membership lookup is the one `session_bootstrap` call; another
   * clinic's header 409; a forged `?tenant=` changes nothing and nothing of tenant B is in the response.
   */
  | { kind: "session-bootstrap"; keys: readonly string[]; nested: Readonly<Record<string, readonly string[]>> }
  /**
   * V2-09e 09E-09 (R-5, T-09E-09): the reference manifest `GET /api/reference/manifest`. No session 401 and no membership 403 (membership lookup only); a
   * locked clinic 403 `SUBSCRIPTION_LOCKED`; every role of the clinic 200 with `private, no-cache` and an ETag, a body of exactly `keys` listing exactly
   * the catalogues its permissions read (each `{ version, shards }`), no cookie; the same ETag answers 304; a forged `?tenant=` changes nothing; the only
   * data access beyond the membership lookup is one `reference_catalogues` read; nothing of tenant B.
   */
  | { kind: "reference-manifest"; keys: readonly string[] }
  /**
   * V2-09e 09E-09 (R-5, T-09E-09): one catalogue shard `GET /api/reference/{catalogue}/{version}/{shard}`. No session 401, no membership 403, roles lacking
   * the catalogue's permission 403 (membership lookup only), a locked clinic 403 `SUBSCRIPTION_LOCKED`; the least-privileged holder 200 with
   * `private, max-age=31536000, immutable`, exactly `keys`, rows of the catalogue's shape and one `reference_shard` call; a stale version 409 `no-store`
   * with a fixed body; an unknown catalogue, a malformed version or shard and a shard out of range 404; a forged `?tenant=` changes nothing; nothing of B.
   */
  | { kind: "reference-shard"; keys: readonly string[] }
  /** Allow-listed probe: no session; the JSON body's keys are a subset of `keys` (no tenant data). */
  | {
      kind: "public-health";
      keys: readonly string[];
      /** Request-client calls the probe may make (03-01/03-13c: `/api/ready` runs the booleans-only readiness RPC as anon). */
      access?: readonly string[];
    };

/**
 * V2-12A 12A-02 (D-14): a route row names the rate-limit policy the handler enforces (`rateLimit`). Every route in
 * {@link D14_RATE_LIMITED_ROUTES} must carry it, and tests/security/rate-limit-guard.spec.ts proves the handler
 * answers 429 with `Retry-After` and the fixed body once that policy's bucket is full.
 */
export type RouteGuard = RouteGuardKind & { rateLimit?: AppRateLimitPolicyName };

/**
 * V2-12A 12A-02 (D-14): the surfaces that must be rate-limited, with their policy. The guard test fails a route or an
 * action listed here whose manifest row lacks the same `rateLimit` (routes) or `ACTION_RATE_LIMITS` entry (actions).
 * API v1 is limited inside its RPCs (12A-05), the AI routes in 12B; the public token pages in `proxy.ts`
 * (tests/rate-limit/proxy-page-limit.spec.ts, tests/e2e/security/public-token-rate-limit.spec.ts).
 */
export const D14_RATE_LIMITED_ROUTES: Readonly<Record<string, AppRateLimitPolicyName>> = {
  "app/api/patients/search/route.ts#GET": "search.patients",
  "app/api/prescriptions/medicines/route.ts#GET": "search.medicines",
  "app/api/terminology/diagnoses/route.ts#GET": "search.terminology",
  "app/api/terminology/substances/route.ts#GET": "search.terminology",
  "app/api/r/[token]/route.ts#GET": "public.token_ip",
  "app/api/reports/view/route.ts#GET": "public.token_ip",
  "app/api/reschedule/[token]/route.ts#GET": "public.token_ip",
  "app/api/reschedule/[token]/route.ts#POST": "public.token_ip",
  "app/api/s/[token]/route.ts#POST": "public.token_ip",
  "app/api/session-status/route.ts#GET": "session.status",
  // V2-14 F-1: per address, in its own key space (`csp-report:<address>`, lib/security/csp-report.ts).
  "app/api/csp-report/route.ts#POST": "public.token_ip",
};

export const D14_RATE_LIMITED_ACTIONS: Readonly<Record<string, AppRateLimitPolicyName>> = {
  "features/staff/actions.ts#inviteStaff": "invite.tenant",
  "features/staff/actions.ts#inviteStaffMemberAction": "invite.tenant",
  "features/staff/actions.ts#resendInvite": "invite.tenant",
  "features/queue/actions.ts#searchTodayQueueForPalette": "palette.user",
  // V2-14 000203 (06-04a): client render-error reports per user, dropped silently when over.
  "features/observability/actions.ts#reportClientRenderError": "client_error.user",
};

/** V2-12A 12A-02: the rate-limit policy each limited action enforces (the action rows' `rateLimit`; see {@link D14_RATE_LIMITED_ACTIONS}). */
export const ACTION_RATE_LIMITS: Readonly<Record<string, AppRateLimitPolicyName>> = {
  "features/staff/actions.ts#inviteStaff": "invite.tenant",
  "features/staff/actions.ts#inviteStaffMemberAction": "invite.tenant",
  "features/staff/actions.ts#resendInvite": "invite.tenant",
  "features/queue/actions.ts#searchTodayQueueForPalette": "palette.user",
  // V2-14 000203 (06-04a): client render-error reports per user, dropped silently when over.
  "features/observability/actions.ts#reportClientRenderError": "client_error.user",
};

export const ACTION_GUARDS: Record<string, ActionGuard> = {
  "app/(dashboard)/settings/clinic/actions.ts#updateClinicProfileAction": "clinic:manage",
  // V2-12B: the scribe (consultations:edit; tenant and visit from the session, the database gate checks the visit's clinic) and the owner's
  // AI opt-in (membership guard, then owner only in the body and in set_ai_opt_in, 42501 AI_OPT_IN_OWNER_ONLY).
  "features/ai/scribe-action.ts#generateScribeDraft": "consultations:edit",
  "features/ai/opt-in-action.ts#setAiOptIn":
    { member: "Owner only: the body refuses every other role before any write, and set_ai_opt_in refuses again (owner of the active, full clinic; audited). V2-11 merge (12B FF-1, D-11): sensitive, then requireRecentAuth (level sensitive) before the write." },
  "features/api-keys/actions.ts#createApiKey": "clinic:manage",
  "features/api-keys/actions.ts#getApiAccess": "clinic:manage",
  "features/api-keys/actions.ts#listApiKeys": "clinic:manage",
  "features/api-keys/actions.ts#revokeApiKey": "clinic:manage",
  "features/api-keys/actions.ts#setApiEnabled": "clinic:manage",
  "features/auth/actions.ts#acceptInviteWithPasswordAction":
    { publicToken: "V2-05 05-07b (AUTH-06): a new invitee sets a password from the /join link; no session exists. The invitation token (64 hex, stored as SHA-256) is the authorisation, after server-side Turnstile, the password policy and FT-05; the account is created only for the invited address." },
  "features/auth/actions.ts#completeSignupAction":
    { self: "V2-13b 13B-02 (AUTH §3.1): the owner signup's last step on the caller's own fresh emailed-code session: sets the entered password again (pre-account hijack guard), signs out the other sessions; password field only." },
  "features/auth/actions.ts#endOtherSessionsAfterSignupAction":
    { self: "CLQ-14 (AUTH §3.1): after the signup page's password sign-in, ends every other session of the caller's own account (the emailed-code one) through signOutOtherSessions (server-only, scope others); no input, the verified session only, keeps the caller's session, no tenant data." },
  "features/auth/actions.ts#signupVerifyGateAction":
    { publicToken: "V2-13b 13B-02 (AUTH §3.1): before each signup code check (no session yet) the address spends one hit of its own signup.verify budget (5 per 15 min, key = HMAC of the address); anything but an email is refused before any data access; answers allowed or not, nothing else." },
  "features/auth/actions.ts#changePasswordAction":
    { self: "Changes the session user's own password (current + new); FT-05 and the A00-5 10-minute bound apply." },
  "features/auth/actions.ts#setNewPasswordAction":
    { self: "Forgot-password final step on the session user's own fresh recovery session (A00-5); FT-05 applies." },
  // V2-11 11-04 (AUTH-08, AUTH-09; D-10, D-11): the caller's own account security (features/auth/security-actions.ts).
  "features/auth/security-actions.ts#recordSignInAction":
    { authenticated: "V2-11 11-04: after a browser sign-in, writes the caller's own auth.sign_in event (log_auth_event: actor auth.uid(), a clinic kept only for an active membership) and answers one boolean (owner TOTP prompt); no input; works for a user of several clinics or none." },
  "features/auth/security-actions.ts#dismissTotpPromptAction":
    { authenticated: "V2-11 11-04: \"Not now\" on the owner TOTP prompt: one timestamp in the caller's own Auth user metadata; no input, no tenant data." },
  "features/auth/security-actions.ts#reauthenticateAction":
    { member: "V2-11 11-04 (D-11): proves the caller again (own TOTP code via mfa.challengeAndVerify, or own password via signInWithPassword on the session's own email); no id in the input; writes the caller's own auth.reauthenticated event." },
  "features/auth/security-actions.ts#startTotpEnrolmentAction":
    { member: "V2-11 11-04: enrols a TOTP factor on the caller's own Auth account (abandoned unverified factors of the caller removed first); no input." },
  "features/auth/security-actions.ts#verifyTotpEnrolmentAction":
    { member: "V2-11 11-04: verifies the caller's own new factor with its first code (GoTrue refuses another user's factor id); event and notice to the caller's own address." },
  "features/auth/security-actions.ts#unenrolTotpAction":
    { member: "V2-11 11-04 (D-11): removes the caller's own factor after requireRecentAuth (a fresh code); sensitive (session_is_live, fresh membership); GoTrue refuses another user's factor id." },
  "features/platform/mfa.ts#platformMfaVerifyAction":
    { platform: "V2-13c 13C-01 (AUTH §4.6, D-3): a platform admin's own aal1 session steps up with a code of the caller's own verified factor (listed from the session); no id in the input." },
  "features/platform/mfa.ts#platformMfaStartAction":
    { platform: "V2-13c 13C-01 (D-3): enrols the platform admin's next TOTP factor on the caller's own Auth account (Phone, then Backup); the first one after requireRecentAuth (password within 10 minutes); no input." },
  "features/platform/mfa.ts#platformMfaConfirmAction":
    { platform: "V2-13c 13C-01: verifies the caller's own new factor with its first code (GoTrue refuses another user's factor id); writes the caller's own auth.mfa_enrolled event." },
  // V2-13c 13C-02 (SUB §9.3; D-2, D-13, D-14): the portal writes. Each refuses anyone but a portal-ready admin (platform_whoami: admin
  // row, aal2, two factors), then calls one caller-bound platform_* RPC whose definer re-applies the actor rule and audits the write.
  "features/platform/actions.ts#extendTrialAction":
    { platform: "V2-13c 13C-02: platform.extend_trial(target clinic, 1..90 days, reason) under the admin's JWT; the target clinic id is the RPC's own authorised subject." },
  "features/platform/actions.ts#setCompAction":
    { platform: "V2-13c 13C-02: platform.set_comp(target clinic, until | null, reason) under the admin's JWT; audited with before/after." },
  "features/platform/actions.ts#grantOverrideAction":
    { platform: "V2-13c 13C-02: platform.grant_override(target clinic, key, enabled, limit, expiry, reason) under the admin's JWT; audited." },
  // CLQ-16 (PO 2026-12-11): the clinic's appointment-reminder limit; platform-admin only, reason required, audited in the RPC.
  "features/platform/actions.ts#setReminderLimitAction":
    { platform: "CLQ-16: platform.set_reminder_limit(target clinic, monthly limit 1..100000, reason) under the admin's JWT; audited with before/after; the sending rule reads it." },
  "features/platform/actions.ts#addReminderCreditsAction":
    { platform: "CLQ-16: platform.add_reminder_credits(target clinic, 1..10000 extra reminders for the clinic's current month, reason) under the admin's JWT; audited with before/after." },
  "features/platform/actions.ts#revokeOverrideAction":
    { platform: "V2-13c 13C-02: platform.revoke_override(target clinic, key, reason) under the admin's JWT; event + audit row." },
  "features/platform/actions.ts#requestReconcileAction":
    { platform: "V2-13c 13C-02: platform.request_reconcile(target clinic, reason) enqueues billing.sync_subscription for the clinic's STORED provider subscription; audited." },
  "features/platform/actions.ts#resetMemberMfaAction":
    { platform: "V2-13c 13C-02 (D-14): platform.reset_member_mfa_record(target user, reason) first (audit row; refuses platform admins and non-members), then features/platform/system deletes exactly the factor ids the RPC answered (Auth admin API, proposed ADR-0005 A6)." },
  "features/platform/actions.ts#createPlanPriceAction":
    { platform: "V2-13c 13C-02: platform.create_plan_price(plan code, base paise, tax bp, provider plan id, active from) under the admin's JWT; a new version, never a rewrite; audited." },
  "features/platform/actions.ts#setProductAvailabilityAction":
    { platform: "V2-13c 13C-02: platform.set_product_availability(plan code, purchasable, visibility); refuses a product without an active price with a provider plan; audited." },
  "features/platform/actions.ts#setPlanTermsAction":
    { platform: "V2-13c 13C-02: platform.set_plan_terms(plan code, trial, grace days, reason) under the admin's JWT; audited with before/after." },
  "features/platform/actions.ts#setPlanEntitlementAction":
    { platform: "V2-13c 13C-02: platform.set_plan_entitlement(plan code, key, enabled, limit, reason); PO-21 refusals in the RPC; audited." },
  "features/platform/actions.ts#updateSettingsAction":
    { platform: "V2-13c 13C-02: platform.update_settings(closed key patch, reason) under the admin's JWT; GSTIN checksum in the RPC; audited." },
  "features/platform/actions.ts#replayDeadLetterAction":
    { platform: "V2-13c 13C-02 (D-13): platform.replay_dead_letter(target job, reason) wraps ops.replay_job behind the actor rule; audited." },
  "features/platform/actions.ts#createCouponAction":
    { platform: "V2-13c 13C-05: platform.create_coupon(spec) under the admin's JWT (13b-ii); percent/amount start paused; audited." },
  "features/platform/actions.ts#generateCodesAction":
    { platform: "V2-13c 13C-05: platform.generate_codes(coupon, count, prefix, single use, assigned emails): the codes are answered once (CSV in the browser), never listed by a read; audited." },
  "features/platform/actions.ts#setCouponStatusAction":
    { platform: "V2-13c 13C-05: platform.set_coupon_status(coupon, status, reason): activation needs both provider offers (13b-ii); audited." },
  "features/platform/actions.ts#registerProviderOfferAction":
    { platform: "V2-13c 13C-05: platform.register_provider_offer(coupon, price, supply type, offer, amount, redemption, cycles); amounts checked by the RPC; audited." },
  "features/platform/actions.ts#revokeRedemptionAction":
    { platform: "V2-13c 13C-05: platform.revoke_redemption(redemption, reason): reserved/applied only; a subscription event and audit row." },
  "features/platform/actions.ts#applyCouponToTenantAction":
    { platform: "V2-13c 13C-05: platform.apply_coupon_to_tenant(target clinic, code, reason): reserves the code and asks the owner to re-confirm; audited." },
  "features/platform/actions.ts#refundPaymentAction":
    { platform: "V2-13c 13C-05: a fresh TOTP step-up on the admin's session, then platform.refund_payment_once(payment, amount, speed, reason code, reason, request id): one refund per request id (13b-ii rules: captured, <= 6 months, <= captured); audited." },
  "features/platform/lifecycle.ts#purgeDryRunAction":
    { platform: "V2-13c 13C-04 (D-9): platform.purge_dry_run() for the clinics due now; counts stored, a backup requested; audited." },
  "features/platform/lifecycle.ts#approvePurgeAction":
    { platform: "V2-13c 13C-04 (D-9): platform.approve_purge(batch, typed confirmation, reason, override) marks a dry-run batch approved; the purge itself runs in the job after the batch's backup; audited." },
  "features/platform/lifecycle.ts#cancelPurgeBatchAction":
    { platform: "V2-13c 13C-04: platform.cancel_purge_batch(batch, reason) for a dry-run or approved batch; audited." },
  "features/platform/lifecycle.ts#runLifecycleNowAction":
    { platform: "V2-13c 13C-04: platform.run_lifecycle_now() enqueues one tenant.lifecycle job; no input; audited." },
  "features/auth/security-actions.ts#requestEmailChangeAction":
    { member: "V2-11 11-04 (D-11, AUTH §3.7): the owner's own sign-in email change through Supabase secure change; sensitive, most-sensitive recent auth, owner role from the fresh membership; staff are refused (re-invite)." },
  "features/auth/security-actions.ts#confirmEmailChangeAction":
    { member: "V2-11 11-04 (AUTH §3.7): the two emailed codes of the caller's own pending email change, verified on a throwaway client for the session's own address; owner only." },
  "features/billing/actions.ts#addInvoiceItem": "billing:collect",
  // V2-10 10-04 (migration 000143): bill corrections (cancel: the desk; refund and void: owner and admin) and the invoice sheet's read.
  "features/billing/actions.ts#cancelInvoice": "billing:collect",
  "features/billing/actions.ts#collectPayment": "billing:collect",
  "features/billing/actions.ts#completeAndBillConsultation": "consultations:edit",
  "features/billing/actions.ts#createInvoice": "billing:collect",
  "features/billing/actions.ts#getInvoiceReceiptPdfSignedUrl": "appointments:view",
  // V2-10 10-05: the receipt's words for the in-app view and its print copy (the PDF route's permission).
  "features/billing/actions.ts#getReceiptView": "appointments:view",
  "features/billing/actions.ts#getInvoiceSheet": "billing:view",
  // V2-10 10-02 (D-10): Sign & Bill's one read on open (public.sign_and_bill_context, INVOKER; the database also requires the visit's own doctor).
  "features/billing/actions.ts#getSignAndBillContext": "consultations:edit",
  "features/billing/actions.ts#getVisitBillingDetails": "appointments:view",
  "features/billing/actions.ts#recordPayment": "billing:collect",
  "features/billing/actions.ts#refundPayment": "billing:refund",
  // V2-10 10-03 (migration 000142): the invoice line commands (definer; the direct invoice_items writes and deleteInvoiceItem are gone).
  "features/billing/actions.ts#removeInvoiceItem": "billing:collect",
  "features/billing/actions.ts#sendConsolidatedConsultationWhatsApp": "prescriptions:view",
  "features/billing/actions.ts#setInvoiceDiscount": "billing:collect",
  "features/billing/actions.ts#shareReceiptViaWhatsApp": "billing:view",
  "features/billing/actions.ts#updateInvoiceItem": "billing:collect",
  "features/billing/actions.ts#voidInvoice": "billing:refund",
  "features/billing/reports-actions.ts#getDailyCollectionReport": "billing:view",
  "features/billing/subscription.ts#getSubscriptionOverview": "clinic:manage",
  // V2-13b 13B-02 (SUB §5.1, §5.4; D-4): billing profile and the owner's trial checkout, while the clinic is incomplete (billing access).
  "features/subscriptions/commands.ts#saveBillingProfileAction": "clinic:manage",
  // CLQ-33 (000213): the clinic logo; the clinic is the session's (set_clinic_logo / clear_clinic_logo derive it and check clinic:manage again).
  "features/clinics/logo-actions.ts#removeClinicLogoAction": "clinic:manage",
  "features/clinics/logo-actions.ts#uploadClinicLogoAction": "clinic:manage",
  // CLQ-32 (000212, CLQ-37 000215): the doctor's own signature. Membership guard, then doctor of the clinic only (D6); nothing names another user or clinic.
  "features/signatures/actions.ts#activateSignatureAction":
    { member: "Doctor only: membership guard, then the body refuses anyone who is not a doctor of the clinic (the doctor role, or CLQ-37 the owner while owner_is_practicing_doctor: one read of the caller's own clinic flag under RLS, fail closed) before any other data access; the CLQ-32 command (000212, rule 000215) acts only for auth.uid() in the active, full clinic and refuses non-doctors again (SIGNATURE_DOCTOR_ONLY). No user or clinic input. Sensitive (signature.activate), then requireRecentAuth (level sensitive, D3) before the write; activate_doctor_signature checks the live session and recent auth again." },
  "features/signatures/actions.ts#discardPendingSignatureAction": { member: "Doctor only: membership guard, then the body refuses anyone who is not a doctor of the clinic (the doctor role, or CLQ-37 the owner while owner_is_practicing_doctor: one read of the caller's own clinic flag under RLS, fail closed) before any other data access; the CLQ-32 command (000212, rule 000215) acts only for auth.uid() in the active, full clinic and refuses non-doctors again (SIGNATURE_DOCTOR_ONLY). No user or clinic input. DELETE of the caller's own pending row under RLS (self, active full clinic)." },
  "features/signatures/actions.ts#removeSignatureAction": { member: "Doctor only: membership guard, then the body refuses anyone who is not a doctor of the clinic (the doctor role, or CLQ-37 the owner while owner_is_practicing_doctor: one read of the caller's own clinic flag under RLS, fail closed) before any other data access; the CLQ-32 command (000212, rule 000215) acts only for auth.uid() in the active, full clinic and refuses non-doctors again (SIGNATURE_DOCTOR_ONLY). No user or clinic input." },
  "features/signatures/actions.ts#setPrintSignatureAction": { member: "Doctor only: membership guard, then the body refuses anyone who is not a doctor of the clinic (the doctor role, or CLQ-37 the owner while owner_is_practicing_doctor: one read of the caller's own clinic flag under RLS, fail closed) before any other data access; the CLQ-32 command (000212, rule 000215) acts only for auth.uid() in the active, full clinic and refuses non-doctors again (SIGNATURE_DOCTOR_ONLY). No user or clinic input." },
  "features/signatures/actions.ts#signatureCaptureStatusAction": { member: "Doctor only: membership guard, then the body refuses anyone who is not a doctor of the clinic (the doctor role, or CLQ-37 the owner while owner_is_practicing_doctor: one read of the caller's own clinic flag under RLS, fail closed) before any other data access; the CLQ-32 command (000212, rule 000215) acts only for auth.uid() in the active, full clinic and refuses non-doctors again (SIGNATURE_DOCTOR_ONLY). No user or clinic input. Reads only the caller's own pending row under RLS." },
  "features/signatures/actions.ts#stageSignatureAction": { member: "Doctor only: membership guard, then the body refuses anyone who is not a doctor of the clinic (the doctor role, or CLQ-37 the owner while owner_is_practicing_doctor: one read of the caller's own clinic flag under RLS, fail closed) before any other data access; the CLQ-32 command (000212, rule 000215) acts only for auth.uid() in the active, full clinic and refuses non-doctors again (SIGNATURE_DOCTOR_ONLY). No user or clinic input." },
  "features/signatures/actions.ts#startSignatureCaptureAction": { member: "Doctor only: membership guard, then the body refuses anyone who is not a doctor of the clinic (the doctor role, or CLQ-37 the owner while owner_is_practicing_doctor: one read of the caller's own clinic flag under RLS, fail closed) before any other data access; the CLQ-32 command (000212, rule 000215) acts only for auth.uid() in the active, full clinic and refuses non-doctors again (SIGNATURE_DOCTOR_ONLY). No user or clinic input. 5 tokens per doctor per hour in the database." },
  // V2-13c 13C-03: the owner's export request (the RPC requires the OWNER) and the download's recent-auth pre-check.
  "features/subscriptions/export-actions.ts#requestTenantExportAction": "clinic:manage",
  "features/subscriptions/export-actions.ts#exportDownloadCheckAction": "clinic:manage",
  // V2-13c 13C-04 (T12, D-11): the owner's deletion request (most-sensitive recent auth; the RPC requires the OWNER and the clinic name).
  "features/subscriptions/export-actions.ts#requestClinicDeletionAction": "clinic:manage",
  "features/subscriptions/export-actions.ts#cancelClinicDeletionAction": "clinic:manage",
  "features/subscriptions/commands.ts#refreshCheckoutAction": "clinic:manage",
  // clinic:manage (owner/admin) in the guard, then owner only in the action (DR7: the owner manages billing alone).
  "features/subscriptions/commands.ts#startTrialCheckoutAction": "clinic:manage",
  "features/subscriptions/commands.ts#verifyCheckoutAction": "clinic:manage",
  // 13B-06 (SUB §14.5 step 2): the code preview, owner only in the action, rate-limited (coupon.user / coupon.ip / coupon.tenant).
  "features/subscriptions/commands.ts#validateCouponAction": "clinic:manage",
  // 13B-05: owner only in the action, recent authentication (AUTH §4.6) before any provider call.
  "features/subscriptions/commands.ts#cancelSubscriptionAction": "clinic:manage",
  "features/subscriptions/commands.ts#startReplacementAction": "clinic:manage",
  "features/subscriptions/commands.ts#verifyReplacementAction": "clinic:manage",
  // CLQ-23: "Check payment status" on the locked page and the payment-due banner: owner or admin (billing access), no input; a
  // provider re-fetch of the session clinic's own subscription, throttled per clinic in the database (status_check).
  "features/subscriptions/commands.ts#checkPaymentStatusAction": "clinic:manage",
  "features/clinics/actions.ts#createClinic":
    { authenticated: "Onboarding: a signed-in user without a clinic creates one; create_clinic_with_owner binds the owner membership to auth.uid()." },
  "features/clinics/actions.ts#switchClinic":
    { authenticated: "The clinic switcher (V2-08 08-05, R-17): a signed-in user picks one of their own clinics; the cookie is written only for an active membership read under RLS, so a forged or foreign id writes nothing." },
  "features/clinics/profile.ts#getClinicProfile": "clinic:view",
  "features/clinics/profile.ts#getClinicProfileWithMembership": "clinic:view",
  "features/clinics/profile.ts#updateClinicProfile": "clinic:manage",
  "features/consultation/actions.ts#completeAndSignConsultation": "consultations:edit",
  "features/consultation/actions.ts#finalizeVisitAmendment": "consultations:edit",
  "features/consultation/actions.ts#getConsultationDraft": "consultations:view",
  "features/consultation/actions.ts#getPatientConsultationHistory": "consultations:view",
  "features/consultation/actions.ts#reopenVisitForAmendment": "consultations:edit",
  "features/consultation/macros-actions.ts#createDoctorMacro": "consultations:edit",
  "features/consultation/macros-actions.ts#deleteDoctorMacro": "consultations:edit",
  "features/consultation/macros-actions.ts#listDoctorMacros": "consultations:edit",
  "features/consultation/macros-actions.ts#updateDoctorMacro": "consultations:edit",
  "features/consultation/actions.ts#saveConsultationDraft": "consultations:edit",
  "features/labs/actions.ts#generateDocumentShareToken": "labs:view",
  "features/labs/actions.ts#getDocumentSignedUrl": "labs:view",
  "features/labs/actions.ts#getPatientDocuments": "labs:view",
  "features/labs/actions.ts#shareLabReportViaWhatsApp": "labs:view",
  "features/labs/actions.ts#uploadLabDocument": "labs:edit",
  "features/notifications/actions.ts#getInAppNotifications":
    { member: "Every member reads their own in-app notifications (recipient-scoped)." },
  "features/notifications/actions.ts#getUnreadNotificationCount":
    { member: "Every member reads their own unread count." },
  "features/notifications/actions.ts#markAllNotificationsRead":
    { member: "Every member marks their own notifications read." },
  "features/notifications/actions.ts#markNotificationRead":
    { member: "Every member marks one of their own notifications read." },
  "features/observability/actions.ts#reportClientRenderError":
    { member: "client render error report (06-04a, R-3): class name and route pattern only, no tenant data." },
  "features/patients/actions.ts#recordPatientAllergies": "consultations:view",
  "features/patients/actions.ts#registerPatient": "patients:edit",
  "features/patients/actions.ts#getPatient": "patients:view",
  "features/patients/actions.ts#getPatients": "patients:view",
  "features/patients/actions.ts#updatePatient": "patients:edit",
  "features/patients/profile-actions.ts#reloadPatientAllergies": "patients:view",
  "features/patients/profile-actions.ts#setPatientAiObjectionAction": "patients:edit",
  "features/patients/profile-actions.ts#voidPatientDocumentAction": "labs:edit",
  // V2-12B 12B-02 (D-10): the consult's AI objection switch (patient-update path, RLS; tenant from the session).
  "features/patients/consent.ts#getCurrentConsent": "patients:view",
  "features/patients/consent.ts#getReminderConsent": "patients:view",
  "features/patients/consent.ts#grantConsent": "patients:edit",
  "features/patients/consent.ts#recordReminderConsent": "patients:edit",
  "features/patients/consent.ts#toggleGlobalConsent": "patients:edit",
  "features/patients/consent.ts#withdrawConsent": "patients:edit",
  "features/patients/dedup.ts#findPotentialDuplicates": "patients:view",
  // V2-13 13-02 (migration 000178): privacy requests. Recording and withdrawing need privacy:request (withdraw: the requester or the owner, in the
  // command); deciding, lifting a restriction and setting the retention need privacy:decide (owner) and are sensitive actions.
  "features/privacy/actions.ts#createPrivacyRequest": "privacy:request",
  "features/privacy/actions.ts#decidePrivacyRequest": "privacy:decide",
  "features/privacy/actions.ts#withdrawPrivacyRequest": "privacy:request",
  "features/privacy/actions.ts#liftPatientRestriction": "privacy:decide",
  "features/privacy/actions.ts#setClinicRetention": "privacy:decide",
  "features/prescriptions/actions.ts#changePrescriptionAction": "prescriptions:edit",
  "features/prescriptions/actions.ts#repeatVisitPlanAction": "prescriptions:edit",
  "features/prescriptions/actions.ts#getRxAllergyContextAction": "consultations:view",
  "features/prescriptions/actions.ts#getDoctorProtocolTemplates": "consultations:view",
  "features/prescriptions/actions.ts#getVisitPrescription": "consultations:view",
  "features/prescriptions/actions.ts#saveDoctorProtocolTemplate": "consultations:edit",
  "features/prescriptions/actions.ts#sharePrescriptionViaWhatsApp": "prescriptions:view",
  "features/queue/actions.ts#checkInVisit": "appointments:edit",
  "features/queue/actions.ts#enqueueWalkIn": "appointments:edit",
  // V2-06 06-04b: the command palette's "Today queue" group; four fields per match.
  "features/queue/actions.ts#searchTodayQueueForPalette": "appointments:view",
  // V2-08 08-01b: the visit state machine's two desk commands replace the open status setter.
  "features/queue/actions.ts#startConsultation": "consultations:edit",
  "features/queue/actions.ts#completeVisit": "appointments:edit",
  "features/referrals/actions.ts#acknowledgeReferral": "consultations:edit",
  "features/referrals/actions.ts#closeReferralLoop": "consultations:edit",
  "features/referrals/actions.ts#createReferral": "consultations:edit",
  "features/referrals/actions.ts#getPatientReferrals": "patients:view",
  "features/referrals/actions.ts#getReferralSignedUrl": "consultations:view",
  "features/referrals/actions.ts#shareReferralLetterViaWhatsApp": "consultations:view",
  "features/referrals/actions.ts#setReferralDirectoryListing": "clinic:manage",
  "features/settings/actions.ts#deleteDoctorScheduleBlock": "appointments:edit",
  "features/settings/actions.ts#getDoctorScheduleBlocks":
    { member: "Schedule blocks are read by every role that books or runs the day (F4)." },
  "features/settings/actions.ts#getMyProfile":
    { member: "The caller's own profile and clinic header." },
  "features/settings/actions.ts#updateClinicSettings": "clinic:manage",
  "features/settings/actions.ts#updateDoctorAvailability":
    { member: "A member edits their own weekly availability (the service binds it to the session user)." },
  "features/settings/actions.ts#updateDoctorSlotDuration":
    { member: "A member edits their own slot duration (the service binds it to the session user)." },
  "features/settings/actions.ts#updateStaffMember": "clinic:manage",
  "features/settings/actions.ts#updateStatutorySettings": "clinic:manage",
  "features/settings/actions.ts#updateRxPrintSettings": "clinic:manage",
  "features/settings/actions.ts#getReminderSettings": "clinic:manage",
  "features/settings/actions.ts#updateReminderSettings": "clinic:manage",
  "features/settings/actions.ts#updateUserProfile":
    { member: "A member edits their own profile." },
  "features/staff/actions.ts#acceptInvite":
    { authenticated: "Invitation acceptance: the invited user has no membership yet; consume_invitation binds the membership to auth.uid() and the token's tenant." },
  "features/staff/actions.ts#getTenantDoctorDirectory":
    { member: "The clinic's doctor list, used by every role's pickers." },
  "features/staff/actions.ts#getTenantDoctorMap":
    { member: "Doctor id to name map, used by every role's views." },
  "features/staff/actions.ts#getTenantStaffDirectory":
    { member: "The clinic's staff list (no contact data beyond what staff:view shows)." },
  "features/staff/actions.ts#inviteStaff": "staff:invite",
  "features/staff/actions.ts#inviteStaffMemberAction": "staff:invite",
  // V2-05 05-05 (AUTH-05): remove_member re-derives the clinic from the target row and binds it to the active clinic.
  "features/staff/actions.ts#removeStaff": "staff:invite",
  // V2-05 05-07b (AUTH-06): resend_invitation / revoke_invitation re-derive the clinic from the invitation row and bind
  // it to the active clinic; owner/admin invitations need an owner.
  "features/staff/actions.ts#resendInvite": "staff:invite",
  "features/staff/actions.ts#revokeInvite": "staff:invite",
  // V2-11 11-03 (D-6, D-7; migration 000173): the commands bind p_tenant_id to the active full clinic and lock the membership there; transfer is
  // owner-only in the service and the database (the static guard is staff:invite, the role check follows).
  "features/staff/actions.ts#suspendStaffAction": "staff:invite",
  "features/staff/actions.ts#reactivateStaffAction": "staff:invite",
  "features/staff/actions.ts#transferOwnershipAction": "staff:invite",
  "features/staff/actions.ts#reloadTeamPageAction": "staff:invite",
  // CLQ-19 (D4; migration 000199): set_member_roles binds p_tenant_id to the active full clinic and re-reads the caller under the per-clinic lock.
  "features/staff/actions.ts#setMemberRoles": "staff:invite",
  "features/terminology/actions.ts#addConsultationDiagnosis": "consultations:edit",
  "features/terminology/actions.ts#getVisitDiagnoses": "consultations:view",
  "features/terminology/actions.ts#removeConsultationDiagnosis": "consultations:edit",
  "features/terminology/actions.ts#updateDiagnosisNote": "consultations:edit",
  "features/visits/actions.ts#getActiveClinicDoctors": "appointments:view",
  "features/visits/actions.ts#getVisitsForDate": "appointments:view",
  "features/visits/actions.ts#recordVisitVitals": "vitals:edit",
  "features/visits/scheduling.ts#registerAndBook": "appointments:edit",
  "features/visits/scheduling.ts#rescheduleVisit": "appointments:edit",
  "features/visits/scheduling.ts#cancelVisit": "appointments:edit",
  "features/visits/scheduling.ts#markNoShow": "appointments:edit",
  "features/visits/scheduling.ts#confirmAppointment": "appointments:edit",
  "features/visits/scheduling.ts#getAvailableSlots": "appointments:view",
  "features/visits/scheduling.ts#getSlotBoard": "appointments:view",
  "features/visits/scheduling.ts#checkSlot": "appointments:view",
  "features/visits/scheduling.ts#getSlotAssist": "appointments:view",
  "features/visits/scheduling.ts#getRescheduleTarget": "appointments:view",
  "features/visits/scheduling.ts#createScheduleBlock": "appointments:edit",
  "features/visits/scheduling.ts#deleteScheduleBlock": "appointments:edit",
  "features/visits/scheduling.ts#getScheduleBlocksForDate": "appointments:view",
  "features/waitlist/actions.ts#addToWaitlist": "appointments:edit",
  "features/waitlist/actions.ts#getWaitlistForDate": "appointments:view",
  "features/waitlist/actions.ts#promoteWaitlistEntry": "appointments:edit",
  "features/webhooks/actions.ts#createWebhookSubscription": "clinic:manage",
  "features/webhooks/actions.ts#deleteWebhookSubscription": "clinic:manage",
  "features/webhooks/actions.ts#listDeliveryLogs": "clinic:manage",
  "features/webhooks/actions.ts#listWebhookSubscriptions": "clinic:manage",
  "features/webhooks/actions.ts#rotateWebhookSecret": "clinic:manage",
  "features/webhooks/actions.ts#testPingWebhook": "clinic:manage",
};

/**
 * Leg 3 positive controls that cannot succeed in the test lane (V2-02 02-06, IR-F2/AR-M2a). Every other action whose
 * valid inputs carry a reference must succeed with them (tests/security/guard/valid-inputs.ts), so a refused forged
 * variant is attributable to the forged reference. An entry here keeps the per-reference variants (nothing of B may
 * come back, B unchanged, no A row references B) but drops the control; adding one is a security decision (say why).
 * The spec fails on an entry for an action that is not in ACTION_GUARDS or has no reference to forge.
 */
export const LEG3_CONTROL_EXEMPT: Record<string, string> = {
  "features/signatures/actions.ts#activateSignatureAction":
    "CLQ-32 (D6): doctor only, and the leg's least-privileged member is not a doctor (refused before any data access); the only id-shaped fields are the forged acting fields, which the strict schema rejects (the doctor and clinic are the session's). Successful paths: tests/e2e/settings/signature.spec.ts and clq32_doctor_signatures.test.sql. The forged variants still run.",
  "features/signatures/actions.ts#setPrintSignatureAction":
    "CLQ-32 (D6): doctor only, and the leg's least-privileged member is not a doctor (refused before any data access); the only id-shaped fields are the forged acting fields, which the strict schema rejects (the doctor and clinic are the session's). Successful paths: tests/e2e/settings/signature.spec.ts and clq32_doctor_signatures.test.sql. The forged variants still run.",
  "features/signatures/actions.ts#signatureCaptureStatusAction":
    "CLQ-32 (D6): doctor only, and the leg's least-privileged member is not a doctor (refused before any data access); the only id-shaped fields are the forged acting fields, which the strict schema rejects (the doctor and clinic are the session's). Successful paths: tests/e2e/settings/signature.spec.ts and clq32_doctor_signatures.test.sql. The forged variants still run.",
  "features/signatures/actions.ts#stageSignatureAction":
    "CLQ-32 (D6): doctor only, and the leg's least-privileged member is not a doctor (refused before any data access); the only id-shaped fields are the forged acting fields, which the strict schema rejects (the doctor and clinic are the session's). Successful paths: tests/e2e/settings/signature.spec.ts and clq32_doctor_signatures.test.sql. The forged variants still run.",
  "features/subscriptions/export-actions.ts#requestClinicDeletionAction":
    "V2-13c 13C-04: a successful control needs the clinic OWNER with most-sensitive recent authentication and the exact clinic name, and would lock the shared world's clinic; covered by tests/e2e/platform/lifecycle.spec.ts (T12) and tenant_archive_purge.test.sql. The forged-id variants still run.",
  "features/subscriptions/commands.ts#cancelSubscriptionAction":
    "V2-13b 13B-05: owner only (the leg's least-privileged holder of clinic:manage is an admin, refused) behind recent authentication, and a success would cancel the shared world's subscription; covered by tests/e2e/billing/owner-billing.spec.ts and owner_billing.test.sql. The forged-id variants still run.",
  "features/subscriptions/commands.ts#startReplacementAction":
    "V2-13b 13B-05: owner only (the leg's least-privileged holder of clinic:manage is an admin, refused) behind recent authentication; a success creates a provider subscription for the shared world's clinic; covered by tests/e2e/billing/owner-billing.spec.ts and owner_billing.test.sql. The forged variants still run.",
  "features/subscriptions/commands.ts#verifyReplacementAction":
    "V2-13b 13B-05: owner only behind recent authentication; a success needs a pending replacement subscription on the caller's clinic and the Fake's checkout signature over it; covered by tests/e2e/billing/owner-billing.spec.ts. The forged-id variants still run.",
  "features/subscriptions/commands.ts#startTrialCheckoutAction":
    "V2-13b 13B-06: owner only (the leg's least-privileged holder of clinic:manage is an admin, refused) and the optional input is an offer code, not an id; a success creates a provider subscription for an incomplete clinic; covered by tests/e2e/onboarding/signup-checkout.spec.ts, tests/e2e/billing/coupon-*.spec.ts and coupons.test.sql. The forged variants still run.",
  "features/subscriptions/commands.ts#validateCouponAction":
    "V2-13b 13B-06: owner only (an admin is refused) and the input is an offer code, never an id: the clinic is the session's; uniform refusal and limits covered by tests/billing/coupon-validation-db.spec.ts and tests/e2e/billing/coupon-limits.spec.ts. The forged variants still run.",
  "features/subscriptions/commands.ts#verifyCheckoutAction":
    "V2-13b 13B-02: owner only, and a successful control needs a provider subscription stored on the caller's clinic plus a checkout signature over it (the Fake's secret); covered by tests/e2e/onboarding/signup-checkout.spec.ts. The forged-id variants still run (another clinic's subscription: refused, nothing of B returned).",
  "features/subscriptions/commands.ts#saveBillingProfileAction":
    "V2-13b 13B-02: the input is a whole billing profile (no id): the generic filler cannot build one; the success path, the version check, the role and the other clinic are covered by owner_onboarding.test.sql and tests/e2e/onboarding/signup-checkout.spec.ts. The forged-id variants still run (B's id as a value: refused, nothing of B written).",
  "features/auth/actions.ts#signupVerifyGateAction":
    "V2-13b 13B-02: public, no session: its only input is an email address (the filler passes ids, refused before any data access); the allowed path spends a limiter hit only and is covered by tests/auth/signup-flows.spec.ts and the J-A1 e2e. The forged variants still run.",
  "features/platform/lifecycle.ts#approvePurgeAction":
    "V2-13c 13C-04: a successful control needs a platform admin (aal2, two factors) and a dry-run batch; covered by supabase/tests/database/tenant_archive_purge.test.sql, tests/lifecycle/tenant-purge-db.spec.ts and tests/e2e/platform/lifecycle.spec.ts. The forged-id variants still run (refused: not an admin).",
  "features/platform/lifecycle.ts#cancelPurgeBatchAction":
    "V2-13c 13C-04: a successful control needs a platform admin and a dry-run batch; covered by platform_rpcs.test.sql (actor loop control). The forged-id variants still run (refused: not an admin).",
  "features/auth/security-actions.ts#verifyTotpEnrolmentAction":
    "V2-11 11-04: a successful control needs a factor just enrolled on the caller's own Auth account and a live TOTP code from its secret; the enrol/verify path is covered by tests/auth/recent-auth-db.spec.ts and tests/e2e/auth/j-a11-owner-totp.spec.ts. The forged-id variants still run (another id: GoTrue refuses, nothing of B returned).",
  "features/auth/security-actions.ts#reauthenticateAction":
    "V2-11 11-04: a successful control needs the caller's own password or a live TOTP code (secrets the generic filler cannot supply); both paths and the refusals are covered by tests/auth/recent-auth-db.spec.ts. The forged-id variants still run (nothing of B returned, no B row touched).",
  "features/auth/security-actions.ts#requestEmailChangeAction":
    "V2-11 11-04: a successful control needs an owner with a fresh password (most-sensitive recent auth) and would start an email change on the shared world's account; covered by tests/e2e/auth/email-change.spec.ts and tests/auth/recent-auth-db.spec.ts. The forged-id variants still run.",
  "features/auth/security-actions.ts#confirmEmailChangeAction":
    "V2-11 11-04: a successful control needs the two emailed codes of a pending change of the caller's own address; covered by tests/e2e/auth/email-change.spec.ts. The forged-id variants still run.",
  "features/platform/mfa.ts#platformMfaVerifyAction":
    "V2-13c 13C-01: a successful control needs a platform admin with a verified factor and a live TOTP code; covered by tests/e2e/platform/access.spec.ts (aal1 device). The forged-id variants still run (refused: not an admin).",
  ...Object.fromEntries(
    [
      ["extendTrialAction", "tests/e2e/platform/tenant-actions.spec.ts"],
      ["setCompAction", "tests/e2e/platform/tenant-actions.spec.ts"],
      ["grantOverrideAction", "tests/e2e/platform/tenant-actions.spec.ts"],
      ["revokeOverrideAction", "tests/e2e/platform/tenant-actions.spec.ts"],
      ["requestReconcileAction", "tests/e2e/platform/tenant-actions.spec.ts"],
      ["resetMemberMfaAction", "tests/e2e/platform/tenant-actions.spec.ts"],
      ["createPlanPriceAction", "tests/e2e/platform/plans-prices.spec.ts"],
      ["setProductAvailabilityAction", "tests/e2e/platform/plans-prices.spec.ts (the refusal; the RPC's success path in the 000085 pgTAP)"],
      ["setPlanTermsAction", "tests/e2e/platform/plans-prices.spec.ts"],
      ["setPlanEntitlementAction", "supabase/tests/database/platform_config_rpcs.test.sql"],
      ["updateSettingsAction", "supabase/tests/database/platform_config_rpcs.test.sql"],
      ["replayDeadLetterAction", "tests/e2e/platform/plans-prices.spec.ts"],
      ["createCouponAction", "tests/e2e/platform/coupons.spec.ts"],
      ["generateCodesAction", "tests/e2e/platform/coupons.spec.ts"],
      ["setCouponStatusAction", "tests/e2e/platform/coupons.spec.ts"],
      ["registerProviderOfferAction", "supabase/tests/database/coupons.test.sql (the RPC; the action maps its inputs only)"],
      ["revokeRedemptionAction", "supabase/tests/database/coupons.test.sql (the RPC; the action maps its inputs only)"],
      ["applyCouponToTenantAction", "tests/e2e/platform/coupons.spec.ts"],
      ["refundPaymentAction", "tests/e2e/platform/refund.spec.ts"],
      ["setReminderLimitAction", "tests/e2e/platform/reminder-limit.spec.ts and supabase/tests/database/clq16_reminder_limit.test.sql"],
      ["addReminderCreditsAction", "tests/e2e/platform/reminder-limit.spec.ts and supabase/tests/database/clq16_reminder_limit.test.sql"],
    ].map(([name, where]) => [
      `features/platform/actions.ts#${name}`,
      `V2-13c 13C-02: a successful control needs a platform admin (platform_admins row, aal2 session, two verified TOTP factors), which the guard world has no caller for; covered by ${where}. The forged-id variants still run (refused: not an admin).`,
    ]),
  ),
  "features/platform/mfa.ts#platformMfaConfirmAction":
    "V2-13c 13C-01: a successful control needs a platform admin, a factor just enrolled on the caller's own account and a live code; covered by tests/e2e/platform/access.spec.ts. The forged-id variants still run (refused: not an admin).",
  "features/auth/security-actions.ts#unenrolTotpAction":
    "V2-11 11-04: a successful control needs the caller's own verified factor and an aal2 session with a fresh code (D-11); covered by tests/auth/recent-auth-db.spec.ts and J-A11. The forged-id variants still run.",
  "features/staff/actions.ts#suspendStaffAction":
    "V2-11 11-03: the world's tenant-A membership is the caller's own, which suspend_member refuses (SELF_SUSPENSION), and suspending another member of the shared world would change the later legs; the success path, the role matrix and the other clinic are covered by supabase/tests/database/staff_lifecycle.test.sql and tests/staff/staff-lifecycle-db.spec.ts. The forged-id variants still run (B's membership: not found).",
  "features/staff/actions.ts#reactivateStaffAction":
    "V2-11 11-03: the world holds no suspended member (reactivate_member answers MEMBER_NOT_SUSPENDED for an active one); covered by staff_lifecycle.test.sql and tests/staff/staff-lifecycle-db.spec.ts. The forged-id variants still run.",
  "features/staff/actions.ts#setMemberRoles":
    "CLQ-19: the world's tenant-A membership is the caller's own and an owner (set_member_roles answers OWNER_VIA_TRANSFER: an owner row is never edited here), and changing another member of the shared world would change the later legs' roles; the success path, the role matrix, STALE_ROLES, LAST_ADMIN and the other clinic are covered by supabase/tests/database/clq19_multi_role.test.sql and tests/staff/multi-role-db.spec.ts. The forged-id variants still run (B's membership: not found).",
  "features/staff/actions.ts#transferOwnershipAction":
    "V2-11 11-03: the world's membership is the caller's own (TRANSFER_TARGET_INVALID) and a transfer would change the shared world's roles; covered by staff_lifecycle.test.sql and tests/staff/staff-lifecycle-db.spec.ts. The forged-id variants still run.",
  "features/privacy/actions.ts#decidePrivacyRequest":
    "V2-13 13-02: a successful control needs a received request of the shared world, and restricting or erasing its patient would hide that patient from every later leg. The success paths and the refusals (another clinic, a non-owner, a decided request) are covered by supabase/tests/database/privacy_requests.test.sql. The forged-id variants still run (B's ids: not found).",
  "features/privacy/actions.ts#withdrawPrivacyRequest":
    "V2-13 13-02: the shared world holds no open request to withdraw; covered by privacy_requests.test.sql. The forged-id variants still run (B's ids: not found).",
  "features/privacy/actions.ts#liftPatientRestriction":
    "V2-13 13-02: the shared world's patient is not restricted (restricting it would hide it from every later leg); covered by privacy_requests.test.sql. The forged-id variants still run (B's ids: not found).",
  "features/ai/scribe-action.ts#generateScribeDraft":
    "V2-12B: AI is off in the Vitest lane (no provider: the deploy switch answers killed before any read), so a tenant-A draft cannot succeed here. The success path and the cross-tenant refusal (another clinic's visit: forbidden, zero provider requests) are proven against the real gateway in tests/ai/gateway-l2.spec.ts and the database gate in definer_functions.test.sql (ai_preflight on B's visit is forbidden). The forged-id variants still run.",
  "features/billing/actions.ts#cancelInvoice":
    "V2-10 10-04: a successful control would cancel the world's one fresh invoice, which the line-command and payment controls use afterwards. The success path, the stale refusal, the money-held refusal and the other clinic are covered by supabase/tests/database/cancel_void_refund.test.sql and tests/billing/cancel-void-refund-db.spec.ts. The forged-id variants still run (B's ids: not found).",
  "features/billing/actions.ts#refundPayment":
    "V2-10 10-04: the world's fresh invoice has no payment, so a refund cannot succeed (REFUND_EXCEEDS_PAID), and paying it first would lock its lines for the line-command controls. Covered by cancel_void_refund.test.sql and tests/billing/cancel-void-refund-db.spec.ts (including 20 parallel refunds). The forged-id variants still run.",
  "features/billing/actions.ts#voidInvoice":
    "V2-10 10-04: a successful control would void the world's one fresh invoice, which the other billing controls use afterwards. Covered by cancel_void_refund.test.sql and tests/billing/cancel-void-refund-db.spec.ts. The forged-id variants still run.",
  "features/auth/actions.ts#acceptInviteWithPasswordAction":
    "V2-05 05-07b: public, token-gated; a successful control needs a freshly minted invitation token, a Turnstile pass and a new account, and would create a membership in the shared world. The success paths are covered by tests/integration/auth/accept-invite.spec.ts; the forged variants still run.",
  "features/staff/actions.ts#resendInvite":
    "V2-05 05-07b: the guard world holds no invitation, and a resend would enqueue an email.invite job in the shared world; the success path (new version, old link dead, exactly one more email) is covered by supabase/tests/database/invitations_v2.test.sql and tests/integration/auth/invite-delivery.spec.ts. The forged-id variants still run (B's ids: not found).",
  "features/staff/actions.ts#revokeInvite":
    "V2-05 05-07b: the guard world holds no invitation; the success path is covered by supabase/tests/database/invitations_v2.test.sql and tests/integration/auth/invite-delivery.spec.ts. The forged-id variants still run (B's ids: not found).",
  "features/clinics/actions.ts#createClinic":
    "Onboarding ({ authenticated }): a successful control would give the shared outsider user a clinic and change the later legs; create_clinic_with_owner is covered by tests/security/membership-guard.spec.ts.",
  "features/clinics/actions.ts#switchClinic":
    "V2-08 08-05 ({ authenticated }): the leg's caller is the shared outsider, who has no membership of tenant A and so correctly cannot switch to it; the success path, the cookie attributes and the refusals (forged, foreign, removed) are covered by tests/clinics/switch-clinic-db.spec.ts. The forged-id variants still run (B's id: refused, nothing written).",
  "features/consultation/macros-actions.ts#updateDoctorMacro":
    "V2-09b 09B-04b: a macro belongs to its doctor (RLS: doctor_id = auth.uid()) and the world holds none for the leg's caller, who differs per leg; a success needs the caller's own macro. The success path, the refusal of another doctor's macro and of another clinic's, and the shape rules are covered by tests/consultation/macros.spec.ts and supabase/tests/database/doctor_text_macros.test.sql. The forged-id variants still run (B's id: not found).",
  "features/consultation/macros-actions.ts#deleteDoctorMacro":
    "V2-09b 09B-04b: as updateDoctorMacro: the world holds no macro of the leg's caller; the success path and the refusals are covered by tests/consultation/macros.spec.ts and supabase/tests/database/doctor_text_macros.test.sql. The forged-id variants still run (B's id: not found).",
  "features/billing/actions.ts#removeInvoiceItem":
    "V2-10 10-03: the world's fresh invoice has one line, and remove_invoice_item keeps the last line of a bill (ITEM_COUNT_INVALID: cancel the bill instead), so a control cannot succeed without a second line. The success path, the stale refusal, the lock after payment and the other clinic are covered by supabase/tests/database/invoice_item_commands.test.sql and tests/billing/invoice-item-commands-db.spec.ts. The forged-id variants still run (B's ids: not found).",
  "features/staff/actions.ts#removeStaff":
    "V2-05 05-05: the world's tenant-A membership is the caller's own, which remove_member refuses (SELF_REMOVAL), and removing any other member of the shared world would change the later legs; the successful path is covered by supabase/tests/database/remove_member.test.sql and tests/integration/auth/remove-member.spec.ts. The forged-id variants still run (B's membership: not found).",
};

const SESSION_RECEIPT: RouteGuard = { kind: "session", permission: "appointments:view", resource: "invoice" };
const CRON: RouteGuard = { kind: "cron-secret" };
const V1_KEY: RouteGuard = { kind: "api-v1", key: true };
const V1_PUBLIC_DOCS: RouteGuard = { kind: "api-v1", key: false };
const WEBHOOK_OTHER_METHOD: RouteGuard = { kind: "webhook-secret", acceptsPost: false };
const RUNNER_OTHER_METHOD: RouteGuard = { kind: "runner-secret", post: false };

export const ROUTE_GUARDS: Record<string, RouteGuard> = {
  // V2-03 03-11b (AUTH-03, T-03-05): Supabase Auth calls the Send Email hook server to server; no session exists, the
  // Standard Webhooks signature with SEND_EMAIL_HOOK_SECRET is the authentication.
  "app/api/auth/send-email/route.ts#POST": { kind: "webhook-signature" },
  // V2-03 03-12b (AUTH-04b, T-03-13): server-side sign-out; same-origin form POST, works with or without a session.
  "app/auth/signout/route.ts#POST": { kind: "signout" },
  // V2-03 03-09b (R-18, T-03-15): the diagnostic error route authenticates with the cron bearer before its flag.
  "app/api/diag/error/route.ts#POST": CRON,
  "app/api/health/route.ts#GET": { kind: "public-health", keys: ["status", "timestamp", "uptime", "region", "release"] },
  // V2-06 06-09a (M-OFFLINE): the stamped service worker script, public (`PUBLIC_PAGE_PREFIXES`) and PHI-free; the
  // browser fetches it with no session on the login page and on every update check.
  "app/sw.js/route.ts#GET": { kind: "public-asset", contentType: "application/javascript" },
  // V2-06 06-06 (R-16, R-21): the installed app's session/access/version poll; the tenant comes from the session only.
  // V2-09e 09E-02 (R-20): real-user timings; any active member of a clinic, closed-list samples only, nothing identifying stored.
  "app/api/rum/route.ts#POST": { kind: "rum-ingest" },
  // V2-14 F-1 (P1-18, D-4 report-to): anonymous CSP violation reports into ops.error_events (closed vocabulary, no URL stored).
  "app/api/csp-report/route.ts#POST": { kind: "csp-report", rateLimit: "public.token_ip" },
  // V2-09e 09E-04 (R-18): the clinic's versions and access level; any active member, numbers and one word, nothing identifying.
  "app/api/live/state/route.ts#GET": { kind: "live-state", keys: ["versions", "access"], domains: ["schedule", "queue", "billing", "settings"] },
  "app/api/session-status/route.ts#GET": { kind: "session-status", keys: ["deploymentId", "accessLevel", "redirect"], rateLimit: "session.status" },
  // V2-09e 09E-13 (R-13): the session bootstrap the shell holds in memory; any active member of a full clinic, display data only (allow-listed).
  "app/api/session/bootstrap/route.ts#GET": {
    kind: "session-bootstrap",
    keys: ["profile", "clinic", "role", "roles", "doctors", "clinics", "rx_print", "versions"],
    nested: {
      profile: ["id", "full_name"],
      clinic: ["id", "name", "zone", "specialties"],
      doctors: ["id", "full_name", "specialty"],
      clinics: ["id", "name"],
      rx_print: ["paper_size", "letterhead_mode", "top_margin", "bottom_margin"],
      versions: ["settings"],
    },
  },
  "app/api/reference/manifest/route.ts#GET": { kind: "reference-manifest", keys: ["catalogues"] },
  "app/api/reference/[catalogue]/[version]/[shard]/route.ts#GET": { kind: "reference-shard", keys: ["catalogue", "version", "shard", "shards", "rows"] },
  // V2-04 04-02 (RL-23, R-18, T-04-01): pg_cron → pg_net → the runner, authenticated by its own constant-time bearer.
  "app/api/jobs/run/route.ts#POST": { kind: "runner-secret", post: true },
  "app/api/jobs/run/route.ts#GET": RUNNER_OTHER_METHOD,
  "app/api/jobs/run/route.ts#PUT": RUNNER_OTHER_METHOD,
  "app/api/jobs/run/route.ts#PATCH": RUNNER_OTHER_METHOD,
  "app/api/jobs/run/route.ts#DELETE": RUNNER_OTHER_METHOD,
  "app/api/ready/route.ts#GET": {
    kind: "public-health",
    // 03-13c (M-PROBE): no migration version and no counts reach an anonymous caller. 04-04 (R-41): `jobs` holds four
    // booleans (backlog, dead24h, runnerStale, alertsCriticalOpen).
    keys: ["status", "checks", "outbox", "jobs", "providers", "correlationId", "timestamp"],
    access: ["rpc:readiness_probe"],
  },
  "app/api/invoices/[id]/receipt-pdf/route.ts#GET": SESSION_RECEIPT,
  // V2-13b 13B-04 (SUB-05, D-13): the clinic's SaaS invoice PDF (owner/admin, billing scope; RLS read, another clinic's id 404).
  "app/api/billing/invoices/[id]/pdf/route.ts#GET": { kind: "session", permission: "clinic:manage", resource: "invoice" },
  // V2-13c 13C-03 (D-7): the owner's export download; clinic:manage, then most-sensitive recent auth, then tenant_export_download
  // (owner of the export's clinic) before a 15-minute signed URL is minted (the only service-role use: signing).
  "app/api/billing/export/[id]/route.ts#GET": { kind: "session", permission: "clinic:manage", resource: "invoice" },
  // V2-10 10-05: the collections register's CSV of the current filter (billing:view; the rows of public.billing_collections, page by page).
  "app/api/billing/collections/csv/route.ts#GET": { kind: "session-csv", permission: "billing:view" },
  "app/api/patients/[id]/export/route.ts#GET": { kind: "session", permission: "exports:create", resource: "patient" },
  "app/api/patients/search/route.ts#GET": {
    kind: "session-search",
    permission: "patients:view",
    keys: ["id", "name", "ageSex", "phoneLast4", "lastVisit"],
    rateLimit: "search.patients",
  },
  "app/api/today/board/route.ts#GET": {
    kind: "session-board",
    permission: "appointments:view",
    keys: ["rows", "generatedAt", "today", "timeZone"],
  },
  // V2-09e 09E-12 (R-10, T-09E-02): the Schedule's range read for the client data layer; the same legs as the board, on the current week.
  // CLQ-9 (000196): slot_load, per-slot booked counts and held flags for the session's own clinic (counts only, no patient data).
  "app/api/schedule/range/route.ts#GET": {
    kind: "session-board",
    permission: "appointments:view",
    keys: ["from", "to", "zone", "server_now", "versions", "clinicians", "blocks", "visits", "waitlist", "slots", "slot_load"],
    currentWeek: true,
  },
  // CLQ-34: the phone Schedule menu's Missed reminders count (a number only, no patient data), read when the menu opens.
  "app/api/schedule/missed-reminders/route.ts#GET": {
    kind: "session-board",
    permission: "appointments:view",
    keys: ["count"],
  },
  "app/api/prescriptions/medicines/route.ts#GET": {
    kind: "session-medicine-search",
    permission: "prescriptions:edit",
    keys: ["id", "kind", "medicine_name", "generic_name", "dose_form", "substance_ids", "dosage", "timing", "duration"],
    rateLimit: "search.medicines",
  },
  "app/api/terminology/substances/route.ts#GET": {
    kind: "session-substance-search",
    permission: "consultations:view",
    keys: ["id", "name"],
    rateLimit: "search.terminology",
  },
  "app/api/terminology/diagnoses/route.ts#GET": {
    kind: "session-diagnosis-search",
    permission: "consultations:view",
    keys: ["id", "name", "icd11", "snomed", "chronic", "custom"],
    rateLimit: "search.terminology",
  },
  "app/api/visits/[id]/prescription-pdf/route.ts#GET": {
    kind: "session",
    permission: "prescriptions:view",
    resource: "visit",
  },
  "app/api/r/[token]/route.ts#GET": { kind: "public-token", token: "path", wrongType: "appointment", rateLimit: "public.token_ip" },
  "app/api/reports/view/route.ts#GET": { kind: "public-token", token: "query", wrongType: "appointment", rateLimit: "public.token_ip" },
  "app/api/reschedule/[token]/route.ts#GET": { kind: "public-token", token: "path", wrongType: "patient_document", rateLimit: "public.token_ip" },
  "app/api/reschedule/[token]/route.ts#POST": { kind: "public-token", token: "path", wrongType: "patient_document", rateLimit: "public.token_ip" },
  // CLQ-32 "Sign on my phone": the phone's upload; the one-time capture token (64 hex, SHA-256 stored) is the only authorisation (submit_signature_capture, anon).
  "app/api/s/[token]/route.ts#POST": { kind: "public-token", token: "path", wrongType: "patient_document", rateLimit: "public.token_ip" },
  "app/api/webhooks/messaging/[provider]/route.ts#POST": { kind: "webhook-secret", acceptsPost: true },
  // V2-13b 13B-01 (SUB §10.1): HMAC of the raw body with RAZORPAY_WEBHOOK_SECRET; only POST is exported (Next answers 405 otherwise).
  "app/api/webhooks/razorpay/route.ts#POST": { kind: "razorpay-webhook" },
  // V2-13b 13B-01 (D-2): the Fake billing control route; 404 outside BILLING_PROVIDER=fake in a local tier.
  "app/api/dev/billing-fake/route.ts#POST": { kind: "dev-only" },
  "app/api/webhooks/messaging/[provider]/route.ts#GET": WEBHOOK_OTHER_METHOD,
  "app/api/webhooks/messaging/[provider]/route.ts#PUT": WEBHOOK_OTHER_METHOD,
  "app/api/webhooks/messaging/[provider]/route.ts#PATCH": WEBHOOK_OTHER_METHOD,
  "app/api/webhooks/messaging/[provider]/route.ts#DELETE": WEBHOOK_OTHER_METHOD,
  "app/api/webhooks/messaging/[provider]/route.ts#OPTIONS": WEBHOOK_OTHER_METHOD,
  // V2-12A 12A-05 (D-9): the voice-bot surface only; each handler is one anon-granted RPC (the key is the credential, its
  // limit api.key / api.tenant runs inside the RPC: tests/api/v1-voice-bot-db.spec.ts).
  "app/api/v1/appointments/[id]/route.ts#PATCH": V1_KEY,
  "app/api/v1/appointments/route.ts#GET": V1_KEY,
  "app/api/v1/appointments/route.ts#POST": V1_KEY,
  "app/api/v1/docs/route.ts#GET": V1_PUBLIC_DOCS,
  "app/api/v1/openapi.json/route.ts#GET": V1_PUBLIC_DOCS,
  "app/api/v1/patients/lookup/route.ts#POST": V1_KEY,
  "app/api/v1/slots/route.ts#GET": V1_KEY,
};
