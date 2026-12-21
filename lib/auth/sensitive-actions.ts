/**
 * V2-09d 09D-01a, ruling R-S (AUTH_REDESIGN §3.5 step 3): the closed list of sensitive actions. This file is the one place
 * the list lives; `tests/auth/sensitive-actions-db.spec.ts` fails when an entry point below skips the check, and when an
 * entry point the list names no longer exists.
 *
 * Every action on the list gets three checks on every call, never from the session-context cookie:
 *   1. `session_is_live()` (migration 000087): the JWT's `session_id` still has a row in `auth.sessions` (refused after
 *      sign-out everywhere, a password change or reset, or a staff removal elsewhere, while the access token is unexpired);
 *   2. a fresh membership and role read from the database (`memberships`; the per-request memo holds only database answers);
 *   3. the access level from the database (`my_tenant_access`).
 * Membership actions get them through the guards' `{ sensitive }` option (`requireServiceContext` / `resolveServiceContext`
 * / `requirePermission`); the two account actions (password change, reset completion) act on the caller's own Auth
 * account with or without a clinic, so they get check 1 only (`lib/auth/session-live.ts`), after their own session read.
 *
 * Everything else keeps the fast path (claims + cookie); RLS and the definer commands re-check membership, role and
 * access in the database on every read and write. Out of scope here (not a session): the `/api/v1` voice-bot routes,
 * whose control is the key itself (checked inside each RPC, 12A-05). The DPDP erasure is decided by the owner in the staff
 * workflow (V2-13 `privacy.decide`); 12A-05 removed `DELETE /api/v1/patients/[id]`. The database-side liveness check inside the
 * RPCs and insert rules is V2-14 backlog.
 *
 * Values: the entry points (`<file>#<export>` for a Server Action, `<file>#<METHOD>` for a route handler), as the
 * server-action inventory names them (`scripts/inventory-server-actions.ts`).
 */
export const SENSITIVE_ACTIONS = {
  // Staff management: invite, remove, role or permission edit.
  "staff.invite": ["features/staff/actions.ts#inviteStaff"],
  // V2-13b 13B-05 (AUTH §4.6, D-11 "subscription and mandate"): the owner's cancel, and every new mandate (resume, change method,
  // re-purchase) with its confirmation.
  "billing.subscription.cancel": ["features/subscriptions/commands.ts#cancelSubscriptionAction"],
  "billing.mandate.change": [
    "features/subscriptions/commands.ts#startReplacementAction",
    "features/subscriptions/commands.ts#verifyReplacementAction",
  ],
  "staff.invite.resend": ["features/staff/actions.ts#resendInvite"],
  "staff.invite.revoke": ["features/staff/actions.ts#revokeInvite"],
  "staff.remove": ["features/staff/actions.ts#removeStaff"],
  // CLQ-19: a staff member's profile (name, phone, credentials); no role (roles: staff.roles_set).
  "staff.role_edit": ["features/settings/actions.ts#updateStaffMember"],
  // CLQ-19 (D4): the role editor (set_member_roles; no recent-auth step, PO 2026-12-11).
  "staff.roles_set": ["features/staff/actions.ts#setMemberRoles"],
  // V2-11 11-03 (D-6, D-7): suspend, reactivate, owner transfer (transfer and admin grants also pass lib/auth/recent-auth-site.ts, 11-04).
  "staff.suspend": ["features/staff/actions.ts#suspendStaffAction"],
  "staff.reactivate": ["features/staff/actions.ts#reactivateStaffAction"],
  "staff.owner_transfer": ["features/staff/actions.ts#transferOwnershipAction"],
  // API keys, the clinic's API switch and webhook subscriptions: create, rotate, delete (12A-05: switch and rotation added).
  "api_keys.create": ["features/api-keys/actions.ts#createApiKey"],
  "api_keys.revoke": ["features/api-keys/actions.ts#revokeApiKey"],
  "api_keys.switch": ["features/api-keys/actions.ts#setApiEnabled"],
  "webhooks.create": ["features/webhooks/actions.ts#createWebhookSubscription"],
  "webhooks.delete": ["features/webhooks/actions.ts#deleteWebhookSubscription"],
  "webhooks.rotate_secret": ["features/webhooks/actions.ts#rotateWebhookSecret"],
  // The DPDP export (the in-app, session route; erasure has no session entry point).
  "dpdp.export": ["app/api/patients/[id]/export/route.ts#GET"],
  // Clinic settings writes.
  "clinic_settings.update": ["features/settings/actions.ts#updateClinicSettings"],
  "clinic_settings.statutory": ["features/settings/actions.ts#updateStatutorySettings"],
  "clinic_settings.rx_print": ["features/settings/actions.ts#updateRxPrintSettings"],
  // CLQ-33: the clinic logo on prescriptions (upload or replace, remove).
  "clinic_settings.logo": ["features/clinics/logo-actions.ts#uploadClinicLogoAction", "features/clinics/logo-actions.ts#removeClinicLogoAction"],
  // V2-11 11-01 (R-35): the referral directory opt-in.
  "clinic_settings.referral_directory": ["features/referrals/actions.ts#setReferralDirectoryListing"],
  // V2-12A 12A-04: the appointment-reminder switch and windows.
  "clinic_settings.reminders": ["features/settings/actions.ts#updateReminderSettings"],
  "clinic_settings.profile": [
    "features/clinics/profile.ts#updateClinicProfile",
    "app/(dashboard)/settings/clinic/actions.ts#updateClinicProfileAction",
  ],
  // Billing and subscription writes (no in-app subscription write exists today; a new one joins this list).
  "billing.invoice.create": ["features/billing/actions.ts#createInvoice"],
  "billing.invoice_item.add": ["features/billing/actions.ts#addInvoiceItem"],
  "billing.invoice_item.update": ["features/billing/actions.ts#updateInvoiceItem"],
  "billing.invoice_item.remove": ["features/billing/actions.ts#removeInvoiceItem"],
  "billing.invoice.discount": ["features/billing/actions.ts#setInvoiceDiscount"],
  "billing.payment.record": ["features/billing/actions.ts#recordPayment"],
  "billing.payment.collect": ["features/billing/actions.ts#collectPayment"],
  "billing.complete_and_bill": ["features/billing/actions.ts#completeAndBillConsultation"],
  // V2-10 10-04 (migration 000143): bill corrections.
  "billing.invoice.cancel": ["features/billing/actions.ts#cancelInvoice"],
  "billing.refund": ["features/billing/actions.ts#refundPayment"],
  "billing.invoice.void": ["features/billing/actions.ts#voidInvoice"],
  // Password and account security.
  "account.password.change": ["features/auth/actions.ts#changePasswordAction"],
  "account.password.reset": ["features/auth/actions.ts#setNewPasswordAction"],
  // V2-11 11-04 (D-11): the owner's sign-in email change and removing the TOTP factor (membership guard with the three
  // checks, then requireRecentAuth).
  "account.email_change": ["features/auth/security-actions.ts#requestEmailChangeAction"],
  "account.mfa_unenrol": ["features/auth/security-actions.ts#unenrolTotpAction"],
  // V2-11 11-07 (review HIGH-2): enrolling a TOTP factor (start and verify).
  "account.mfa_enrol": ["features/auth/security-actions.ts#startTotpEnrolmentAction", "features/auth/security-actions.ts#verifyTotpEnrolmentAction"],
  // Any call to an external AI provider (every AI gateway entry point).
  "ai.scribe.generate": ["features/ai/scribe-action.ts#generateScribeDraft"],
  // V2-12B 12B-02: the owner's AI opt-in and opt-out (consent to the AI terms).
  "ai.opt_in": ["features/ai/opt-in-action.ts#setAiOptIn"],
  // V2-13 13-02: the owner's privacy decisions (decide a request, lift a restriction, set the clinical retention).
  "privacy.decide": ["features/privacy/actions.ts#decidePrivacyRequest"],
  "privacy.restriction_lift": ["features/privacy/actions.ts#liftPatientRestriction"],
  "privacy.retention": ["features/privacy/actions.ts#setClinicRetention"],
  // CLQ-32 (PO D3): a new signature image becomes the doctor's active signature (printed on medical documents).
  "signature.activate": ["features/signatures/actions.ts#activateSignatureAction"],
} as const satisfies Record<string, readonly string[]>;

export type SensitiveAction = keyof typeof SENSITIVE_ACTIONS;

/** The account actions: liveness only (no clinic membership is involved). */
export const ACCOUNT_SENSITIVE_ACTIONS = ["account.password.change", "account.password.reset"] as const satisfies readonly SensitiveAction[];

/** Every entry point on the list, with its action. */
export function sensitiveEntryPoints(): Array<{ action: SensitiveAction; entry: string }> {
  return (Object.entries(SENSITIVE_ACTIONS) as Array<[SensitiveAction, readonly string[]]>).flatMap(([action, entries]) =>
    entries.map((entry) => ({ action, entry })),
  );
}

/**
 * V2-11 11-04 (D-11, AUTH_REDESIGN §3.5 / §4.6; T-11-05): the entry points that also need RECENT authentication
 * (`requireRecentAuth(action, level)` in `lib/auth/recent-auth.ts`: aal2 with a fresh TOTP code when the user has a verified
 * factor, else a password within 10 minutes; `most-sensitive` also re-checks the session is live). Each listed entry
 * point awaits it after its context guard and before any write (11-07b: staff.suspend / staff.reactivate are gated by their
 * database command, which refuses and rolls back); `tests/auth/recent-auth-db.spec.ts` calls every one with a
 * stale session and expects `RECENT_AUTH_REQUIRED` (a new entry without a case there fails).
 *
 * D-11 list as written: subscription and mandate pages (no in-app write exists yet; a new one joins here), role grants
 * (owner/admin invitations; CLQ-19: the role editor has no recent-auth step, PO D4), owner transfer, owner email change, API keys and
 * webhooks, data export, clinic deletion (none exists in-app), MFA unenrol. Refund/void are not on it (D-11).
 */
export const RECENT_AUTH_ACTIONS = {
  // CLQ-19: `staff.role_edit` (updateStaffMember) left this list: it no longer changes a role (name and profile only); roles change through
  // setMemberRoles, which has no recent-auth step (PO 2026-12-11, D4 point 2 rejected).
  // V2-11 11-07 (review L-2): removing an owner or an admin.
  "staff.remove": { level: "sensitive", entries: ["features/staff/actions.ts#removeStaff"], when: "owner or admin target" },
  // V2-11 11-07b (review re-check of HIGH-1): an owner/admin invitation grants the role when consumed; a resend re-issues it.
  "staff.invite": { level: "sensitive", entries: ["features/staff/actions.ts#inviteStaff"], when: "owner or admin role" },
  "staff.invite.resend": { level: "sensitive", entries: ["features/staff/actions.ts#resendInvite"], when: "owner or admin invitation" },
  // V2-11 11-07b (re-check MEDIUM): suspending or reactivating an owner or an admin (as removal). The database command is the gate
  // (it knows the target's role after the lock; no app pre-read, so a staff suspension keeps its round trips); the action answers
  // the refusal through recentAuthRefusalAfterDb, and nothing is written.
  "staff.suspend": { level: "sensitive", entries: ["features/staff/actions.ts#suspendStaffAction"], when: "owner or admin target" },
  "staff.reactivate": { level: "sensitive", entries: ["features/staff/actions.ts#reactivateStaffAction"], when: "owner or admin target" },
  "staff.owner_transfer": { level: "most-sensitive", entries: ["features/staff/actions.ts#transferOwnershipAction"] },
  // V2-13b 13B-05: subscription and mandate (the D-11 list's first row now has its in-app writes).
  "billing.subscription.cancel": { level: "sensitive", entries: ["features/subscriptions/commands.ts#cancelSubscriptionAction"] },
  "billing.mandate.change": {
    level: "sensitive",
    entries: ["features/subscriptions/commands.ts#startReplacementAction", "features/subscriptions/commands.ts#verifyReplacementAction"],
  },
  "api_keys.create": { level: "sensitive", entries: ["features/api-keys/actions.ts#createApiKey"] },
  "api_keys.revoke": { level: "sensitive", entries: ["features/api-keys/actions.ts#revokeApiKey"] },
  "api_keys.switch": { level: "sensitive", entries: ["features/api-keys/actions.ts#setApiEnabled"] },
  "webhooks.create": { level: "sensitive", entries: ["features/webhooks/actions.ts#createWebhookSubscription"] },
  "webhooks.delete": { level: "sensitive", entries: ["features/webhooks/actions.ts#deleteWebhookSubscription"] },
  "webhooks.rotate_secret": { level: "sensitive", entries: ["features/webhooks/actions.ts#rotateWebhookSecret"] },
  "dpdp.export": { level: "most-sensitive", entries: ["app/api/patients/[id]/export/route.ts#GET"] },
  "account.email_change": { level: "most-sensitive", entries: ["features/auth/security-actions.ts#requestEmailChangeAction"] },
  "account.mfa_unenrol": { level: "sensitive", entries: ["features/auth/security-actions.ts#unenrolTotpAction"] },
  // V2-11 11-07 (review HIGH-2): enrolment (an unattended aal1 session must not enrol an attacker's factor).
  "account.mfa_enrol": {
    level: "sensitive",
    entries: ["features/auth/security-actions.ts#startTotpEnrolmentAction", "features/auth/security-actions.ts#verifyTotpEnrolmentAction"],
  },
  // V2-11 merge (12B FF-1): the owner's AI opt-in and opt-out (consent to the AI terms for the clinic).
  "ai.opt_in": { level: "sensitive", entries: ["features/ai/opt-in-action.ts#setAiOptIn"] },
  // CLQ-32 (PO D3): the password re-check before a new signature goes live (activate_doctor_signature repeats it).
  "signature.activate": { level: "sensitive", entries: ["features/signatures/actions.ts#activateSignatureAction"] },
} as const satisfies Partial<Record<SensitiveAction, { level: "sensitive" | "most-sensitive"; entries: readonly string[]; when?: string }>>;

export type RecentAuthAction = keyof typeof RECENT_AUTH_ACTIONS;

/** Options of the context guards: name the sensitive action to get the three checks above. */
export interface GuardOptions {
  sensitive?: SensitiveAction;
}
