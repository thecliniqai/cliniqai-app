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
  "staff.invite.resend": ["features/staff/actions.ts#resendInvite"],
  "staff.invite.revoke": ["features/staff/actions.ts#revokeInvite"],
  "staff.remove": ["features/staff/actions.ts#removeStaff"],
  "staff.role_edit": ["features/settings/actions.ts#updateStaffMember"],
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
  // Any call to an external AI provider (every AI gateway entry point).
  "ai.scribe.generate": ["features/ai/scribe-action.ts#generateScribeDraft"],
  // V2-12B 12B-02: the owner's AI opt-in and opt-out (consent to the AI terms).
  "ai.opt_in": ["features/ai/opt-in-action.ts#setAiOptIn"],
  // V2-13 13-02: the owner's privacy decisions (decide a request, lift a restriction, set the clinical retention).
  "privacy.decide": ["features/privacy/actions.ts#decidePrivacyRequest"],
  "privacy.restriction_lift": ["features/privacy/actions.ts#liftPatientRestriction"],
  "privacy.retention": ["features/privacy/actions.ts#setClinicRetention"],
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

/** Options of the context guards: name the sensitive action to get the three checks above. */
export interface GuardOptions {
  sensitive?: SensitiveAction;
}
