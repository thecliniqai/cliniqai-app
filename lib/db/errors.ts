import { appError, isAppErrorReason, type AppError, type AppErrorCode } from "@/lib/errors/app-error";

/**
 * Postgres / PostgREST error → {@link AppError} (TARGET_ARCHITECTURE §6; V2-03 03-07, AD-7).
 *
 * | SQLSTATE            | AppError                                                                  |
 * |---------------------|---------------------------------------------------------------------------|
 * | 23505               | CONFLICT, reason = the constraint name (upper snake) when present         |
 * | 23503               | PRECONDITION_FAILED                                                       |
 * | 23514, 23P01        | CONFLICT, reason = the constraint name                                    |
 * | 42501               | FORBIDDEN (RLS, a revoked EXECUTE, or an RPC's role check); UNAUTHENTICATED, |
 * |                     | reason SESSION_REVOKED, when a sensitive command finds the session ended  |
 * | P0001               | the code registered for the raised reason in {@link RPC_REASON_CODES}; an |
 * |                     | unregistered reason → CONFLICT                                            |
 * | P0002               | NOT_FOUND, reason = the raised reason                                     |
 * | 55P03               | CONFLICT, reason LOCK_TIMEOUT (an RPC's lock_timeout expired)             |
 * | 40P01, 40001        | CONFLICT, reason CONCURRENT_WRITE (deadlock victim / serialization        |
 * |                     | failure: a concurrent write won; retrying is safe; V2-05 05-11c)          |
 * | 22P02, 22007, 22008 | VALIDATION_FAILED (a value the column type refuses: a malformed uuid,     |
 * |                     | timestamp or number; V2-05 05-11c)                                        |
 * | anything else       | INTERNAL                                                                  |
 *
 * The returned message is always a fixed text (the caller's `messages` or the default for the code): never the
 * driver's message, details or hint, which can carry row values. A reason is kept only when it has the closed
 * upper-snake shape (an atomic-command RPC raises `RAISE EXCEPTION 'OVERPAYMENT' USING ERRCODE = 'P0001'`); other
 * raised text is dropped.
 */
export interface DbErrorLike {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

/** Machine reasons raised by the atomic-command RPCs (`RAISE … USING ERRCODE = 'P0001'`) and their codes. */
export const RPC_REASON_CODES: Readonly<Record<string, AppErrorCode>> = {
  ACTOR_INVALID: "FORBIDDEN",
  AMOUNT_INVALID: "VALIDATION_FAILED",
  METHOD_INVALID: "VALIDATION_FAILED",
  INPUT_INVALID: "VALIDATION_FAILED",
  IDEMPOTENCY_MISMATCH: "IDEMPOTENCY_MISMATCH",
  INVOICE_NOT_PAYABLE: "CONFLICT",
  OVERPAYMENT: "CONFLICT",
  OUTBOX_SUBJECT_INVALID: "INTERNAL",
  // V2-04 04-03a (migration 000035): the message enqueue RPCs. A subject outside the caller's active clinic is raised
  // as P0002 (not found); a patient that is not the visit's patient as P0001, mapped to the same code.
  SUBJECT_MISMATCH: "NOT_FOUND",
  TEMPLATE_NOT_ALLOWED: "VALIDATION_FAILED",
  RECIPIENT_NOT_ALLOWED: "VALIDATION_FAILED",
  // V2-04 04-03b (migration 000036): the webhook enqueue RPCs. An event outside the closed set (or a subject not in the
  // event's state) and the test-ping limit (5 per clinic per 60 s).
  EVENT_NOT_ALLOWED: "VALIDATION_FAILED",
  RATE_LIMITED: "RATE_LIMITED",
  // V2-04 04-03c (migration 000037): ops.replay_job refuses a job that is missing, not dead, or an erased unmatched reply.
  JOB_NOT_REPLAYABLE: "CONFLICT",
  // V2-05 05-06 (migration 000062): the referrals directory/consent trigger. The target clinic is not listed in the
  // referral directory (or is the referral's own clinic); a history snapshot without the patient's consent.
  REFERRAL_TARGET_NOT_LISTED: "VALIDATION_FAILED",
  REFERRAL_CONSENT_REQUIRED: "VALIDATION_FAILED",
  // V2-05 05-11b (migration 000074): a referral's target doctor is not an owner/doctor of the target clinic.
  REFERRAL_TARGET_DOCTOR_INVALID: "VALIDATION_FAILED",
  // V2-05 05-09a (migration 000083): billing_internal.start_trial (service role) refuses a clinic that is not
  // `incomplete`, a second trial, and a price that is inactive or not a purchasable base plan with a trial.
  SUBSCRIPTION_STATE_INVALID: "CONFLICT",
  TRIAL_ALREADY_CONSUMED: "CONFLICT",
  PLAN_PRICE_INVALID: "VALIDATION_FAILED",
  // V2-13b 13B-01 (migration 000180): the provider seam (service role only). A snapshot that is not the lib/billing/snapshot.ts
  // shape; a snapshot whose subscription is not the clinic's stored mapping (or whose notes name another clinic); a webhook event
  // record with an invalid id, type or payload.
  SNAPSHOT_INVALID: "VALIDATION_FAILED",
  PROVIDER_SUBSCRIPTION_MISMATCH: "CONFLICT",
  WEBHOOK_EVENT_INVALID: "VALIDATION_FAILED",
  // V2-05 05-09b (migration 000085): the platform.* RPCs. An override for a key that is not in entitlement_keys; a
  // product made purchasable without a price active now that carries a provider plan id (acceptance 13), or a trial /
  // retired plan made purchasable. (PLATFORM_ADMIN_REQUIRED / PLATFORM_ACTOR_INVALID are 42501 → FORBIDDEN.)
  ENTITLEMENT_KEY_UNKNOWN: "VALIDATION_FAILED",
  PRODUCT_PRICE_REQUIRED: "PRECONDITION_FAILED",
  PRODUCT_STATE_INVALID: "CONFLICT",
  // V2-13c 13C-02 (migration 000188): platform portal RPCs. An unknown platform setting; an invalid supplier GSTIN (format or
  // checksum); a plan entitlement change PO-21 forbids (ai.* on a base plan, core.* off); an assisted MFA reset of a platform
  // admin, or of a user without a factor. TENANT_NOT_FOUND / OVERRIDE_NOT_FOUND are P0002 (→ NOT_FOUND).
  SETTING_UNKNOWN: "VALIDATION_FAILED",
  GSTIN_INVALID: "VALIDATION_FAILED",
  ENTITLEMENT_CHANGE_REFUSED: "PRECONDITION_FAILED",
  MFA_RESET_REFUSED: "FORBIDDEN",
  MFA_NOT_ENROLLED: "CONFLICT",
  // V2-13c 13C-05 (portal Coupons and Refund over the 13b-ii RPCs, migrations 000192-000195): offer coupons switched off; a refund of a
  // payment that is not captured, older than 6 months or beyond the captured amount. COUPON_NOT_FOUND / PAYMENT_NOT_FOUND are P0002.
  OFFER_COUPONS_DISABLED: "PRECONDITION_FAILED",
  PAYMENT_NOT_CAPTURED: "CONFLICT",
  REFUND_TOO_OLD: "PRECONDITION_FAILED",
  REFUND_EXCEEDS_CAPTURED: "VALIDATION_FAILED",
  // V2-05 05-05 (migration 000087): remove_member. The clinic's only active owner; removing oneself; a member already
  // removed; a revoked invitation (consume_invitation). MEMBER_NOT_FOUND is P0002 (→ NOT_FOUND); STAFF_REMOVE_FORBIDDEN
  // and OWNER_REQUIRED are 42501 (→ FORBIDDEN by SQLSTATE).
  LAST_OWNER: "CONFLICT",
  SELF_REMOVAL: "VALIDATION_FAILED",
  MEMBER_NOT_ACTIVE: "CONFLICT",
  INVITATION_REVOKED: "CONFLICT",
  // CLQ-19 (migration 000199): set_member_roles and invite_staff(roles). Owner is never set or invited here (ownership moves
  // only through transfer_ownership); the role set changed on another device since the editor read it; the last active
  // admin removing their own admin role, or a change that would leave the clinic with no active owner or admin.
  OWNER_VIA_TRANSFER: "VALIDATION_FAILED",
  STALE_ROLES: "CONFLICT",
  LAST_ADMIN: "CONFLICT",
  // V2-05 05-07a (migration 000088): invitations v2. An address that is already a member; resend/revoke of an invitation
  // that is no longer pending. INVITATION_NOT_FOUND is P0002 (→ NOT_FOUND); STAFF_INVITE_FORBIDDEN and SYSTEM_ONLY are
  // 42501 (→ FORBIDDEN by SQLSTATE).
  ALREADY_MEMBER: "CONFLICT",
  INVITATION_NOT_PENDING: "CONFLICT",
  // V2-05 05-07b (migration 000089): invitation_accept_context found two live accounts for the invited address.
  INVITATION_ACCOUNT_AMBIGUOUS: "CONFLICT",
  // V2-05 05-10a (SUB-02): the clinic's access level is not `full`.
  SUBSCRIPTION_LOCKED: "SUBSCRIPTION_LOCKED",
  // V2-05 05-10c (migration 000091, AI-03): ai_reserve raises AI_<preflight code> (AI-06 L2 contract); an unknown
  // feature key; enabling the opt-in without a terms version. AI_RESERVATION_NOT_FOUND is P0002 (→ NOT_FOUND);
  // AI_OPT_IN_OWNER_ONLY is 42501 (→ FORBIDDEN by SQLSTATE).
  AI_FEATURE_UNKNOWN: "VALIDATION_FAILED",
  AI_FORBIDDEN: "FORBIDDEN",
  AI_LOCKED: "SUBSCRIPTION_LOCKED",
  AI_KILLED: "PRECONDITION_FAILED",
  AI_NOT_ENTITLED: "PRECONDITION_FAILED",
  AI_NOT_OPTED_IN: "PRECONDITION_FAILED",
  AI_PATIENT_OBJECTED: "PRECONDITION_FAILED",
  AI_OVER_QUOTA: "PRECONDITION_FAILED",
  AI_TERMS_VERSION_INVALID: "VALIDATION_FAILED",
  // V2-05 05-12 (migration 000092): committing a reservation that expired (M-AIEXP; the gateway discards that draft);
  // an AI feature with no quota key in the catalogue (IND L-2, a configuration error). AI_OBJECTION_CLEAR_FORBIDDEN
  // is 42501 (→ FORBIDDEN by SQLSTATE).
  AI_RESERVATION_EXPIRED: "CONFLICT",
  AI_QUOTA_NOT_CONFIGURED: "PRECONDITION_FAILED",
  // V2-12B 12B-01 (migration 000165, D-7): a reservation recorded for another visit or feature.
  AI_RESERVATION_VISIT_MISMATCH: "CONFLICT",
  // V2-12B 12B-03 (migration 000166): AI provenance on a consult save that does not match the call (another visit, user or clinic, not ok, or
  // older than 2 h), or a call already accepted.
  AI_PROVENANCE_INVALID: "VALIDATION_FAILED",
  // V2-07 07-00 (migration 000095, R-2): private.command_claim / command_complete. A write command needs its
  // client_request_id (PWA-06a; IDEMPOTENCY_MISMATCH above covers the same id used for another request); completing a
  // claim this transaction did not make is a programming fault.
  CLIENT_REQUEST_ID_REQUIRED: "VALIDATION_FAILED",
  COMMAND_NOT_CLAIMED: "INTERNAL",
  // V2-07 07-01 (migration 000097): the clinical commands. A second sign-off / an unsigned visit to amend / a visit that
  // is not reopened / a visit that can no longer be queued conflict with the visit's state; a sign-off needs a diagnosis
  // or a clinical note; the amendment reason is 10-500 characters.
  ALREADY_SIGNED: "CONFLICT",
  SIGN_CONTENT_REQUIRED: "PRECONDITION_FAILED",
  VISIT_NOT_SIGNED: "CONFLICT",
  AMENDMENT_NOT_OPEN: "CONFLICT",
  AMENDMENT_REASON_INVALID: "VALIDATION_FAILED",
  // V2-09a 09A-06a (migration 000111, review A-3): the reopen waits until the signed version's Rx PDF is archived (by its signer); retryable.
  RX_ARCHIVE_PENDING: "CONFLICT",
  // V2-09b 09B-01 (migration 000112): the consult draft save. The draft was read at an older version (another tab, device or the nurse's
  // vitals wrote since): the client rebases and asks (R-5). A sealed, completed or cancelled visit takes no draft.
  DRAFT_CONFLICT: "CONFLICT",
  DRAFT_LOCKED: "CONFLICT",
  // V2-09c 09C-02 (migration 000118, R-7, AI-11): a medicine that matches a recorded allergy is refused until the doctor gives a reason.
  ALLERGY_MATCH: "CONFLICT",
  // V2-09c 09C-06a (migration 000120, A-8): the allergy list changed since the editor read it; nothing written, the editor reloads.
  ALLERGIES_CHANGED: "CONFLICT",
  VISIT_NOT_CHECKABLE: "CONFLICT",
  // V2-07 07-03 (migration 000098): the front-desk commands. The doctor's slot is taken / outside the clinic-local shifts /
  // inside a schedule block (register_and_book; the overbook confirmation re-sends with the override); a visit this user
  // signed that already has its invoice (complete_and_bill). PATIENT_NOT_FOUND / DOCTOR_NOT_FOUND are P0002 (→ NOT_FOUND).
  SLOT_TAKEN: "CONFLICT",
  SLOT_OFF_DUTY: "CONFLICT",
  SLOT_BLOCKED: "CONFLICT",
  // CLQ-9 (migration 000196, D1): the doctor's day off (a disabled weekday, a day with no shifts, or an all-day block) refuses a
  // booking whatever the overrides; walk-ins are not affected.
  SLOT_DAY_OFF: "CONFLICT",
  // CLQ-18 (migration 000197): the tenants gate trigger refuses a practice speciality that is not released platform-wide.
  SPECIALTY_NOT_AVAILABLE: "VALIDATION_FAILED",
  ALREADY_BILLED: "CONFLICT",
  // CLQ-28 (migration 000210): a caller without billing:collect sent bill items while the clinic's doctor_bill_items_enabled is off.
  DOCTOR_BILL_ITEMS_OFF: "FORBIDDEN",
  // V2-10 10-01 (migration 000140, D-8): private.step_create_invoice refuses a new bill for a cancelled or no-show visit.
  VISIT_NOT_BILLABLE: "CONFLICT",
  // V2-07 07-04a (migration 000099): a visit that is not waiting or in consultation cannot be signed (F-6); one reason per
  // invoice-item cause (F-8) instead of the generic INPUT_INVALID.
  VISIT_NOT_SIGNABLE: "CONFLICT",
  ITEM_COUNT_INVALID: "VALIDATION_FAILED",
  ITEM_DESCRIPTION_INVALID: "VALIDATION_FAILED",
  ITEM_PRICE_INVALID: "VALIDATION_FAILED",
  ITEM_QUANTITY_INVALID: "VALIDATION_FAILED",
  INVOICE_TOTAL_INVALID: "VALIDATION_FAILED",
  // V2-08 08-01b (migration 000100): the visit state machine (R-7) refuses a status change its table does not list; a check-in
  // is for a booking of the clinic-local today (R-8); a visit that is not waiting or in consultation, or is signed, is not
  // completed at the desk.
  VISIT_TRANSITION_INVALID: "CONFLICT",
  VISIT_NOT_TODAY: "CONFLICT",
  VISIT_NOT_COMPLETABLE: "CONFLICT",
  // V2-08 08-04a (migration 000103): the staff scheduling commands. A visit that cannot be moved, cancelled, marked a no-show
  // or confirmed from its status; a no-show before the appointment time; a past slot; a waitlist entry that is no longer
  // waiting. WAITLIST_ENTRY_NOT_FOUND is P0002 (-> NOT_FOUND).
  VISIT_NOT_RESCHEDULABLE: "CONFLICT",
  VISIT_NOT_CANCELLABLE: "CONFLICT",
  VISIT_NOT_MARKABLE: "CONFLICT",
  VISIT_NOT_CONFIRMABLE: "CONFLICT",
  NO_SHOW_TOO_EARLY: "CONFLICT",
  SLOT_IN_PAST: "VALIDATION_FAILED",
  WAITLIST_ENTRY_CLOSED: "CONFLICT",
  // V2-09e 09E-07 (migration 000126, R-19): the row version the screen showed is not the row's now; nothing was written. The text is fixed
  // (`ROW_CHANGED_MESSAGE`, added to every command's messages by `callCommand`).
  ROW_CHANGED: "CONFLICT",
  // V2-10 10-03 (migration 000142): the invoice line commands. A bill with any payment (or not issued) cannot change its lines or discount (D-4); a change
  // that would leave the discount above the charges (F-2, before the 23514 CHECK). INVOICE_ITEM_NOT_FOUND is P0002 (-> NOT_FOUND).
  INVOICE_LOCKED: "CONFLICT",
  DISCOUNT_EXCEEDS_SUBTOTAL: "CONFLICT",
  // V2-10 10-04 (migration 000143): cancel, refund, void. A bill with money held cannot be cancelled (refund or void it); refunds never above payments
  // (checked under the invoice lock); a cancelled or void bill is closed.
  INVOICE_HAS_PAYMENTS: "CONFLICT",
  REFUND_EXCEEDS_PAID: "CONFLICT",
  INVOICE_NOT_REFUNDABLE: "CONFLICT",
  // V2-10 10-06 (migration 000145, L-2): a refund by a method above what that method collected net on the bill (money goes back the way it came).
  REFUND_METHOD_EXCEEDS_COLLECTED: "CONFLICT",
  // V2-11 11-02 (migration 000172, D-5): a document void needs a reason of 3-500 characters; a voided document is not voided again and takes no new
  // share link. DOCUMENT_NOT_FOUND is P0002 (-> NOT_FOUND).
  VOID_REASON_INVALID: "VALIDATION_FAILED",
  DOCUMENT_VOIDED: "CONFLICT",
  // V2-11 11-03 (migration 000173, D-6, D-7): nobody suspends themself; reactivate only a suspended member; an owner transfer goes to an active admin of
  // the clinic. MEMBER_NOT_FOUND is P0002 (-> NOT_FOUND); OWNER_REQUIRED and FORBIDDEN are 42501 (-> FORBIDDEN by SQLSTATE).
  SELF_SUSPENSION: "VALIDATION_FAILED",
  MEMBER_NOT_SUSPENDED: "CONFLICT",
  TRANSFER_TARGET_INVALID: "CONFLICT",
  // V2-11 11-07 (migration 000175, D-11): a D-11 command refused in the database for want of recent authentication (the app
  // re-runs its gate for the dialog's step: recentAuthRefusalAfterDb).
  RECENT_AUTH_REQUIRED: "FORBIDDEN",
  // V2-13 13-02 (migration 000178): a write to a restricted patient's record (read-only, owner included); a minor's reminder consent
  // without a guardian; a privacy request no longer in a state that allows the step; lifting the restriction of an erased patient.
  PATIENT_RESTRICTED: "FORBIDDEN",
  GUARDIAN_REQUIRED: "VALIDATION_FAILED",
  REQUEST_STATE_INVALID: "CONFLICT",
  PATIENT_ERASED: "CONFLICT",
  PATIENT_NOT_RESTRICTED: "CONFLICT",
};

/** Reason of a deadlock victim (40P01) or serialization failure (40001): a concurrent write won; retrying is safe. */
export const CONCURRENT_WRITE = "CONCURRENT_WRITE";

/** Fixed texts keyed by reason (checked first) or by code. */
export type DbErrorMessages = Partial<Record<AppErrorCode | string, string>>;

const CONSTRAINT_IN_MESSAGE = /constraint "([a-z][a-z0-9_]{0,62})"/;

function constraintReason(err: DbErrorLike): string | undefined {
  const name = CONSTRAINT_IN_MESSAGE.exec(err.message ?? "")?.[1];
  return name ? name.toUpperCase() : undefined;
}

function raisedReason(err: DbErrorLike): string | undefined {
  return isAppErrorReason(err.message) ? err.message : undefined;
}

function classify(err: DbErrorLike): { code: AppErrorCode; reason?: string } {
  switch (err.code) {
    case "23505":
    case "23514":
    case "23P01":
      return { code: "CONFLICT", reason: constraintReason(err) };
    case "23503":
      return { code: "PRECONDITION_FAILED" };
    case "42501":
      // V2-14 000201 (D-9, SEC-14-019): the session behind a still-valid token was ended (sign out everywhere): the signed-out answer.
      if (raisedReason(err) === SESSION_REVOKED) return { code: "UNAUTHENTICATED", reason: SESSION_REVOKED };
      return { code: "FORBIDDEN" };
    case "P0001": {
      const reason = raisedReason(err);
      return { code: (reason && RPC_REASON_CODES[reason]) || "CONFLICT", reason };
    }
    case "P0002":
      return { code: "NOT_FOUND", reason: raisedReason(err) };
    case "55P03":
      return { code: "CONFLICT", reason: "LOCK_TIMEOUT" };
    case "40P01":
    case "40001":
      return { code: "CONFLICT", reason: CONCURRENT_WRITE };
    case "22P02":
    case "22007":
    case "22008":
      return { code: "VALIDATION_FAILED" };
    default:
      return { code: "INTERNAL" };
  }
}

export function mapDbError(err: DbErrorLike | null | undefined, messages: DbErrorMessages = {}): AppError {
  const { code, reason } = err && typeof err === "object" ? classify(err) : { code: "INTERNAL" as const };
  const message = (reason !== undefined ? messages[reason] : undefined) ?? messages[code];
  return appError(code, { message, reason });
}

/**
 * V2-14 000201 (D-9, SEC-14-019): raised (42501) by `private.assert_session_live()` in the sensitive definer commands when the
 * caller's access token names a session that "sign out everywhere" (or expiry) ended. Mapped to UNAUTHENTICATED ("Please sign in again.").
 */
export const SESSION_REVOKED = "SESSION_REVOKED";

/** Reason of {@link unaffectedRowsError}: the write matched no row the caller may change. */
export const ROW_NOT_AFFECTED = "ROW_NOT_AFFECTED";

/**
 * A DELETE (or UPDATE) that RLS may filter (V2-05 05-04, R-22, T-05-07). PostgREST answers a write whose rows the
 * caller's policies exclude with success and 0 rows, so a service that only checks `error` reports a silent no-op as
 * done (research Pitfall 11). Request the affected rows with `.select("id")` on the write and pass them here: fewer
 * than `expected` → FORBIDDEN with reason {@link ROW_NOT_AFFECTED} (the service read the row first, so it exists for
 * the caller; their role in the active clinic may not change it). Write the audit row only when this returns null.
 */
export function unaffectedRowsError(rows: unknown, expected = 1, messages: DbErrorMessages = {}): AppError | null {
  const affected = Array.isArray(rows) ? rows.length : 0;
  if (affected >= expected) return null;
  return appError("FORBIDDEN", { message: messages[ROW_NOT_AFFECTED] ?? messages.FORBIDDEN, reason: ROW_NOT_AFFECTED });
}
