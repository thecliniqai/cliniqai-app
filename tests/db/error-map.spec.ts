/**
 * V2-03 03-07 (TARGET §6, AD-7): Postgres / PostgREST errors map to a stable AppError code with a fixed message.
 * The driver's message, details and hint never reach the result, whatever they contain.
 */
import { describe, expect, it } from "vitest";
import { mapDbError, RPC_REASON_CODES } from "@/lib/db/errors";
import { appError, DEFAULT_APP_ERROR_MESSAGES, type AppErrorCode } from "@/lib/errors/app-error";

// Synthetic driver texts that look like what Postgres puts in a message or detail (row values included).
const ROW_DETAIL = "Key (phone)=(+91 90000 00001) already exists.";

describe("mapDbError: SQLSTATE table", () => {
  const cases: Array<[string, { code: string; message: string; details?: string }, AppErrorCode, string | undefined]> = [
    ["42501 (RLS / revoked EXECUTE / role check)", { code: "42501", message: "permission denied for function record_payment" }, "FORBIDDEN", undefined],
    ["P0002 with a raised reason", { code: "P0002", message: "INVOICE_NOT_FOUND" }, "NOT_FOUND", "INVOICE_NOT_FOUND"],
    ["P0002 with free text", { code: "P0002", message: "query returned no rows for id 42" }, "NOT_FOUND", undefined],
    [
      "23505 unique violation",
      { code: "23505", message: 'duplicate key value violates unique constraint "payments_tenant_command_id"', details: ROW_DETAIL },
      "CONFLICT",
      "PAYMENTS_TENANT_COMMAND_ID",
    ],
    ["23503 foreign key", { code: "23503", message: 'insert violates foreign key constraint "payments_invoice_id_fkey"', details: ROW_DETAIL }, "PRECONDITION_FAILED", undefined],
    ["23514 check", { code: "23514", message: 'new row violates check constraint "payments_amount_check"', details: ROW_DETAIL }, "CONFLICT", "PAYMENTS_AMOUNT_CHECK"],
    ["23P01 exclusion", { code: "23P01", message: 'conflicting key value violates exclusion constraint "visits_no_overlap"' }, "CONFLICT", "VISITS_NO_OVERLAP"],
    ["55P03 lock timeout", { code: "55P03", message: "canceling statement due to lock timeout" }, "CONFLICT", "LOCK_TIMEOUT"],
    // V2-05 05-11c (INT L-3): a deadlock victim or a serialization failure lost to a concurrent write (retry-safe).
    ["40P01 deadlock", { code: "40P01", message: "deadlock detected", details: "Process 101 waits for ShareLock on transaction 9" }, "CONFLICT", "CONCURRENT_WRITE"],
    ["40001 serialization failure", { code: "40001", message: "could not serialize access due to concurrent update" }, "CONFLICT", "CONCURRENT_WRITE"],
    // 05-11c (INT L-4): a value the column type refuses is the caller's input, not a server fault.
    ["22P02 invalid text representation", { code: "22P02", message: 'invalid input syntax for type uuid: "Synthetic+919000000000"' }, "VALIDATION_FAILED", undefined],
    ["22007 invalid datetime format", { code: "22007", message: 'invalid input syntax for type timestamp with time zone: "x"' }, "VALIDATION_FAILED", undefined],
    ["22008 datetime field overflow", { code: "22008", message: 'date/time field value out of range: "2031-13-45"' }, "VALIDATION_FAILED", undefined],
    ["P0001 OVERPAYMENT", { code: "P0001", message: "OVERPAYMENT" }, "CONFLICT", "OVERPAYMENT"],
    ["P0001 INVOICE_NOT_PAYABLE", { code: "P0001", message: "INVOICE_NOT_PAYABLE" }, "CONFLICT", "INVOICE_NOT_PAYABLE"],
    ["P0001 ACTOR_INVALID", { code: "P0001", message: "ACTOR_INVALID" }, "FORBIDDEN", "ACTOR_INVALID"],
    ["P0001 AMOUNT_INVALID", { code: "P0001", message: "AMOUNT_INVALID" }, "VALIDATION_FAILED", "AMOUNT_INVALID"],
    ["P0001 METHOD_INVALID", { code: "P0001", message: "METHOD_INVALID" }, "VALIDATION_FAILED", "METHOD_INVALID"],
    ["P0001 INPUT_INVALID", { code: "P0001", message: "INPUT_INVALID" }, "VALIDATION_FAILED", "INPUT_INVALID"],
    ["P0001 IDEMPOTENCY_MISMATCH", { code: "P0001", message: "IDEMPOTENCY_MISMATCH" }, "IDEMPOTENCY_MISMATCH", "IDEMPOTENCY_MISMATCH"],
    ["P0001 OUTBOX_SUBJECT_INVALID (a programming fault)", { code: "P0001", message: "OUTBOX_SUBJECT_INVALID" }, "INTERNAL", "OUTBOX_SUBJECT_INVALID"],
    // V2-04 04-03a: the message enqueue RPCs (migration 000035).
    ["P0002 SUBJECT_MISMATCH (subject outside the active clinic)", { code: "P0002", message: "SUBJECT_MISMATCH" }, "NOT_FOUND", "SUBJECT_MISMATCH"],
    ["P0001 SUBJECT_MISMATCH (patient is not the visit's)", { code: "P0001", message: "SUBJECT_MISMATCH" }, "NOT_FOUND", "SUBJECT_MISMATCH"],
    ["P0001 TEMPLATE_NOT_ALLOWED", { code: "P0001", message: "TEMPLATE_NOT_ALLOWED" }, "VALIDATION_FAILED", "TEMPLATE_NOT_ALLOWED"],
    ["P0001 RECIPIENT_NOT_ALLOWED", { code: "P0001", message: "RECIPIENT_NOT_ALLOWED" }, "VALIDATION_FAILED", "RECIPIENT_NOT_ALLOWED"],
    ["P0001 EVENT_NOT_ALLOWED", { code: "P0001", message: "EVENT_NOT_ALLOWED" }, "VALIDATION_FAILED", "EVENT_NOT_ALLOWED"],
    ["P0001 RATE_LIMITED", { code: "P0001", message: "RATE_LIMITED" }, "RATE_LIMITED", "RATE_LIMITED"],
    // V2-04 04-03c (000037): ops.replay_job (postgres only; registered so the map stays complete).
    ["P0001 JOB_NOT_REPLAYABLE", { code: "P0001", message: "JOB_NOT_REPLAYABLE" }, "CONFLICT", "JOB_NOT_REPLAYABLE"],
    // 05-11b (000074): the referral target-doctor guard.
    ["P0001 REFERRAL_TARGET_DOCTOR_INVALID", { code: "P0001", message: "REFERRAL_TARGET_DOCTOR_INVALID" }, "VALIDATION_FAILED", "REFERRAL_TARGET_DOCTOR_INVALID"],
    ["P0001 ENTITLEMENT_KEY_UNKNOWN (05-09b)", { code: "P0001", message: "ENTITLEMENT_KEY_UNKNOWN" }, "VALIDATION_FAILED", "ENTITLEMENT_KEY_UNKNOWN"],
    ["P0001 PRODUCT_PRICE_REQUIRED (05-09b)", { code: "P0001", message: "PRODUCT_PRICE_REQUIRED" }, "PRECONDITION_FAILED", "PRODUCT_PRICE_REQUIRED"],
    ["P0001 PRODUCT_STATE_INVALID (05-09b)", { code: "P0001", message: "PRODUCT_STATE_INVALID" }, "CONFLICT", "PRODUCT_STATE_INVALID"],
    ["42501 PLATFORM_ADMIN_REQUIRED (05-09b)", { code: "42501", message: "PLATFORM_ADMIN_REQUIRED" }, "FORBIDDEN", undefined],
    // V2-05 05-05 (000087): remove_member and the revoked-invitation refusal.
    ["P0001 SELF_REMOVAL (05-05)", { code: "P0001", message: "SELF_REMOVAL" }, "VALIDATION_FAILED", "SELF_REMOVAL"],
    ["P0001 LAST_OWNER (05-05)", { code: "P0001", message: "LAST_OWNER" }, "CONFLICT", "LAST_OWNER"],
    ["P0001 MEMBER_NOT_ACTIVE (05-05)", { code: "P0001", message: "MEMBER_NOT_ACTIVE" }, "CONFLICT", "MEMBER_NOT_ACTIVE"],
    ["P0001 INVITATION_REVOKED (05-05)", { code: "P0001", message: "INVITATION_REVOKED" }, "CONFLICT", "INVITATION_REVOKED"],
    ["P0002 MEMBER_NOT_FOUND (05-05)", { code: "P0002", message: "MEMBER_NOT_FOUND" }, "NOT_FOUND", "MEMBER_NOT_FOUND"],
    ["42501 OWNER_REQUIRED (05-05)", { code: "42501", message: "OWNER_REQUIRED" }, "FORBIDDEN", undefined],
    // V2-05 05-07a (000088): invitations v2.
    ["P0001 ALREADY_MEMBER (05-07a)", { code: "P0001", message: "ALREADY_MEMBER" }, "CONFLICT", "ALREADY_MEMBER"],
    ["P0001 INVITATION_NOT_PENDING (05-07a)", { code: "P0001", message: "INVITATION_NOT_PENDING" }, "CONFLICT", "INVITATION_NOT_PENDING"],
    ["P0001 INVITATION_ACCOUNT_AMBIGUOUS (05-07b)", { code: "P0001", message: "INVITATION_ACCOUNT_AMBIGUOUS" }, "CONFLICT", "INVITATION_ACCOUNT_AMBIGUOUS"],
    ["P0002 INVITATION_NOT_FOUND (05-07a)", { code: "P0002", message: "INVITATION_NOT_FOUND" }, "NOT_FOUND", "INVITATION_NOT_FOUND"],
    ["42501 SYSTEM_ONLY (05-07a)", { code: "42501", message: "SYSTEM_ONLY" }, "FORBIDDEN", undefined],
    // V2-14 000201 (D-9, SEC-14-019): an ended session behind a still-valid token is the signed-out answer, not a permission refusal.
    ["42501 SESSION_REVOKED (V2-14 D-9)", { code: "42501", message: "SESSION_REVOKED" }, "UNAUTHENTICATED", "SESSION_REVOKED"],
    // V2-07 07-00 (000095): the idempotent command helpers.
    ["P0001 CLIENT_REQUEST_ID_REQUIRED (07-00)", { code: "P0001", message: "CLIENT_REQUEST_ID_REQUIRED" }, "VALIDATION_FAILED", "CLIENT_REQUEST_ID_REQUIRED"],
    ["P0001 COMMAND_NOT_CLAIMED (07-00, a programming fault)", { code: "P0001", message: "COMMAND_NOT_CLAIMED" }, "INTERNAL", "COMMAND_NOT_CLAIMED"],
    // V2-07 07-01 (000097): the clinical commands.
    ["P0001 ALREADY_SIGNED (07-01)", { code: "P0001", message: "ALREADY_SIGNED" }, "CONFLICT", "ALREADY_SIGNED"],
    ["P0001 SIGN_CONTENT_REQUIRED (07-01)", { code: "P0001", message: "SIGN_CONTENT_REQUIRED" }, "PRECONDITION_FAILED", "SIGN_CONTENT_REQUIRED"],
    ["P0001 VISIT_NOT_SIGNED (07-01)", { code: "P0001", message: "VISIT_NOT_SIGNED" }, "CONFLICT", "VISIT_NOT_SIGNED"],
    ["P0001 AMENDMENT_NOT_OPEN (07-01)", { code: "P0001", message: "AMENDMENT_NOT_OPEN" }, "CONFLICT", "AMENDMENT_NOT_OPEN"],
    ["P0001 AMENDMENT_REASON_INVALID (07-01)", { code: "P0001", message: "AMENDMENT_REASON_INVALID" }, "VALIDATION_FAILED", "AMENDMENT_REASON_INVALID"],
    ["P0001 VISIT_NOT_CHECKABLE (07-01)", { code: "P0001", message: "VISIT_NOT_CHECKABLE" }, "CONFLICT", "VISIT_NOT_CHECKABLE"],
    // V2-07 07-03 (000098): the front-desk commands.
    ["P0001 SLOT_TAKEN (07-03)", { code: "P0001", message: "SLOT_TAKEN" }, "CONFLICT", "SLOT_TAKEN"],
    ["P0001 SLOT_OFF_DUTY (07-03)", { code: "P0001", message: "SLOT_OFF_DUTY" }, "CONFLICT", "SLOT_OFF_DUTY"],
    ["P0001 SLOT_BLOCKED (07-03)", { code: "P0001", message: "SLOT_BLOCKED" }, "CONFLICT", "SLOT_BLOCKED"],
    ["P0001 ALREADY_BILLED (07-03)", { code: "P0001", message: "ALREADY_BILLED" }, "CONFLICT", "ALREADY_BILLED"],
    ["P0002 PATIENT_NOT_FOUND (07-03)", { code: "P0002", message: "PATIENT_NOT_FOUND" }, "NOT_FOUND", "PATIENT_NOT_FOUND"],
    ["P0002 DOCTOR_NOT_FOUND (07-03)", { code: "P0002", message: "DOCTOR_NOT_FOUND" }, "NOT_FOUND", "DOCTOR_NOT_FOUND"],
    // V2-07 07-04a (000099): the sign-off status rule and the per-cause invoice item reasons.
    ["P0001 VISIT_NOT_SIGNABLE (07-04a)", { code: "P0001", message: "VISIT_NOT_SIGNABLE" }, "CONFLICT", "VISIT_NOT_SIGNABLE"],
    ["P0001 ITEM_COUNT_INVALID (07-04a)", { code: "P0001", message: "ITEM_COUNT_INVALID" }, "VALIDATION_FAILED", "ITEM_COUNT_INVALID"],
    ["P0001 ITEM_DESCRIPTION_INVALID (07-04a)", { code: "P0001", message: "ITEM_DESCRIPTION_INVALID" }, "VALIDATION_FAILED", "ITEM_DESCRIPTION_INVALID"],
    ["P0001 ITEM_PRICE_INVALID (07-04a)", { code: "P0001", message: "ITEM_PRICE_INVALID" }, "VALIDATION_FAILED", "ITEM_PRICE_INVALID"],
    ["P0001 ITEM_QUANTITY_INVALID (07-04a)", { code: "P0001", message: "ITEM_QUANTITY_INVALID" }, "VALIDATION_FAILED", "ITEM_QUANTITY_INVALID"],
    ["P0001 INVOICE_TOTAL_INVALID (07-04a)", { code: "P0001", message: "INVOICE_TOTAL_INVALID" }, "VALIDATION_FAILED", "INVOICE_TOTAL_INVALID"],
    ["P0001 unregistered reason", { code: "P0001", message: "SOME_FUTURE_REASON" }, "CONFLICT", "SOME_FUTURE_REASON"],
    ["P0001 free text (an older RAISE)", { code: "P0001", message: "visit 1b2c has 2 live invoices for Synthetic Patient" }, "CONFLICT", undefined],
    ["XX000 internal", { code: "XX000", message: "SPIKE_FAULT" }, "INTERNAL", undefined],
    ["57014 statement timeout", { code: "57014", message: "canceling statement due to statement timeout" }, "INTERNAL", undefined],
    ["PGRST202 unknown function", { code: "PGRST202", message: "Could not find the function public.record_payment" }, "INTERNAL", undefined],
    ["no code", { code: "", message: "fetch failed" }, "INTERNAL", undefined],
  ];

  it.each(cases)("%s", (_name, err, code, reason) => {
    const mapped = mapDbError(err);
    expect(mapped.code).toBe(code);
    expect(mapped.reason).toBe(reason);
    expect(mapped.message).toBe(DEFAULT_APP_ERROR_MESSAGES[code]);
    const serialised = JSON.stringify(mapped);
    if (err.message !== reason) expect(serialised).not.toContain(err.message);
    expect(serialised).not.toContain("+91");
  });

  it("23P01 from visits_no_double_booking (V2-05 05-08) → CONFLICT, reason = the constraint, the caller's fixed text", () => {
    const err = {
      code: "23P01",
      message: 'conflicting key value violates exclusion constraint "visits_no_double_booking"',
      details: "Key (tenant_id, doctor_id, public.visit_slot(scheduled_at, estimated_duration_minutes))=(...) conflicts with existing key",
    };
    const mapped = mapDbError(err, { VISITS_NO_DOUBLE_BOOKING: "Synthetic slot-taken text." });
    expect(mapped).toEqual(appError("CONFLICT", { message: "Synthetic slot-taken text.", reason: "VISITS_NO_DOUBLE_BOOKING" }));
    expect(JSON.stringify(mapped)).not.toContain("Key (");
  });

  it("null, undefined and non-objects map to INTERNAL", () => {
    for (const err of [null, undefined, "boom" as unknown as null, 42 as unknown as null]) {
      expect(mapDbError(err)).toEqual({ code: "INTERNAL", message: DEFAULT_APP_ERROR_MESSAGES.INTERNAL });
    }
  });

  it("an unknown error keeps no driver text in the message, reason or serialised form", () => {
    const err = { code: "XX000", message: `internal error near ${ROW_DETAIL}`, details: ROW_DETAIL, hint: ROW_DETAIL };
    const mapped = mapDbError(err);
    expect(mapped).toEqual({ code: "INTERNAL", message: DEFAULT_APP_ERROR_MESSAGES.INTERNAL });
    expect(Object.keys(mapped).sort()).toEqual(["code", "message"]);
  });

  it("05-12 reasons: an expired AI reservation is a CONFLICT, an unmetered AI feature a PRECONDITION_FAILED", () => {
    expect(mapDbError({ code: "P0001", message: "AI_RESERVATION_EXPIRED" })).toMatchObject({ code: "CONFLICT", reason: "AI_RESERVATION_EXPIRED" });
    expect(mapDbError({ code: "P0001", message: "AI_QUOTA_NOT_CONFIGURED" })).toMatchObject({
      code: "PRECONDITION_FAILED",
      reason: "AI_QUOTA_NOT_CONFIGURED",
    });
    expect(mapDbError({ code: "42501", message: "AI_OBJECTION_CLEAR_FORBIDDEN" })).toMatchObject({ code: "FORBIDDEN" });
  });

  it("every registered RPC reason maps to its registered code", () => {
    for (const [reason, code] of Object.entries(RPC_REASON_CODES)) {
      expect(mapDbError({ code: "P0001", message: reason })).toMatchObject({ code, reason });
    }
  });
});

describe("mapDbError: fixed messages", () => {
  const messages = { OVERPAYMENT: "The amount is more than the balance due.", NOT_FOUND: "Invoice not found.", INTERNAL: "Failed." };

  it("a reason message wins over the code message", () => {
    expect(mapDbError({ code: "P0001", message: "OVERPAYMENT" }, messages).message).toBe(messages.OVERPAYMENT);
  });

  it("falls back to the code message, then the default", () => {
    expect(mapDbError({ code: "P0002", message: "INVOICE_NOT_FOUND" }, messages).message).toBe(messages.NOT_FOUND);
    expect(mapDbError({ code: "XX000", message: "boom" }, messages).message).toBe(messages.INTERNAL);
    expect(mapDbError({ code: "42501", message: "denied" }, messages).message).toBe(DEFAULT_APP_ERROR_MESSAGES.FORBIDDEN);
  });

  it("a reason of the wrong shape is dropped, never used as a message key or echoed", () => {
    const mapped = mapDbError({ code: "P0001", message: "overpayment of 500" }, { "overpayment of 500": "x" });
    expect(mapped).toEqual({ code: "CONFLICT", message: DEFAULT_APP_ERROR_MESSAGES.CONFLICT });
  });
});

describe("appError", () => {
  it("keeps the cause off the wire (not enumerable, not serialised)", () => {
    const cause = new Error(ROW_DETAIL);
    const err = appError("INTERNAL", { cause });
    expect(err.cause).toBe(cause);
    expect(JSON.stringify(err)).not.toContain("+91");
    expect({ ...err }).not.toHaveProperty("cause");
  });

  it("drops a reason that is not upper snake case", () => {
    expect(appError("CONFLICT", { reason: "Key (phone)=(x)" })).not.toHaveProperty("reason");
    expect(appError("CONFLICT", { reason: "SLOT_TAKEN" }).reason).toBe("SLOT_TAKEN");
  });
});
