import { z } from "zod";

/**
 * V2-12A 12A-05 (D-9..D-13): the shared pieces of the API v1 contracts. These zod 4 schemas are the source of the
 * published OpenAPI document (`scripts/api/gen-openapi.mjs` -> `lib/api/openapi/openapi.json`); the route handlers
 * parse requests and answers with them, so the spec and the behaviour cannot drift. Relative imports only: the
 * generator loads this module outside Next.
 */

/** Every refusal the API answers, with its HTTP status (the SQL side: `private.api_v1_status`, migration 000163). */
export const API_ERROR_STATUS = {
  INVALID_KEY: 401,
  SCOPE_DENIED: 403,
  CLINIC_LOCKED: 403,
  NOT_FOUND: 404,
  ROW_CHANGED: 409,
  SLOT_TAKEN: 409,
  SLOT_UNAVAILABLE: 409,
  INVALID_STATE: 409,
  VALIDATION_FAILED: 422,
  IDEMPOTENCY_MISMATCH: 422,
  RATE_LIMITED: 429,
  INTERNAL: 500,
} as const;

export type ApiErrorCode = keyof typeof API_ERROR_STATUS;
export const API_ERROR_CODES = Object.keys(API_ERROR_STATUS) as [ApiErrorCode, ...ApiErrorCode[]];

/** The fixed text of each code: never a database message, a row value or a hint about another clinic. */
export const API_ERROR_MESSAGE: Readonly<Record<ApiErrorCode, string>> = {
  INVALID_KEY: "The API key is missing, invalid, expired or revoked.",
  SCOPE_DENIED: "This API key may not use this resource.",
  CLINIC_LOCKED: "The API is not available for this clinic.",
  NOT_FOUND: "Not found in this clinic.",
  ROW_CHANGED: "The appointment changed since it was read. Read it again and retry.",
  SLOT_TAKEN: "The slot is no longer free.",
  SLOT_UNAVAILABLE: "The doctor is not available at that time.",
  INVALID_STATE: "The appointment cannot be changed in its current state.",
  VALIDATION_FAILED: "A value in the request is not valid.",
  IDEMPOTENCY_MISMATCH: "This Idempotency-Key was used with a different request.",
  RATE_LIMITED: "Too many requests. Try again shortly.",
  INTERNAL: "An internal error occurred.",
};

export const ErrorBody = z
  .object({
    error: z.object({
      code: z.enum(API_ERROR_CODES),
      message: z.string(),
    }),
  })
  .meta({ id: "Error" });

/** An id: any 8-4-4-4-12 hex form (the database generates v4; synthetic fixtures use others). */
export const Uuid = z.guid();
/** A clinic calendar date, YYYY-MM-DD. */
export const IsoDate = z.iso.date();
/** An instant with an offset or Z, e.g. 2026-12-06T04:30:00Z. */
export const IsoDateTime = z.iso.datetime({ offset: true });

export const Appointment = z
  .object({
    id: Uuid,
    patient_id: Uuid,
    doctor_id: Uuid,
    scheduled_at: IsoDateTime,
    duration_minutes: z.int(),
    status: z.string(),
    version: z.int().describe("Send as expected_version to change the appointment."),
  })
  .meta({ id: "Appointment" });

/** The scopes a key can hold (D-11); the first four make an appointments key. */
export const API_SCOPES = ["slots:read", "appointments:read", "appointments:write", "patients:lookup", "webhooks:manage"] as const;
export type ApiScope = (typeof API_SCOPES)[number];
export const VOICE_BOT_SCOPES: readonly ApiScope[] = ["slots:read", "appointments:read", "appointments:write", "patients:lookup"];
