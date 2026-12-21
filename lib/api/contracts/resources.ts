import { z } from "zod";
import { Appointment, IsoDate, IsoDateTime, Uuid, type ApiErrorCode, type ApiScope } from "./common";

/** GET /api/v1/slots */
export const SlotsQuery = z.object({
  doctor_id: Uuid.optional(),
  from: IsoDate,
  to: IsoDate.optional().describe("Defaults to `from`; at most 14 days after it."),
});
export const SlotsResponse = z
  .object({
    data: z.object({
      doctors: z.array(z.object({ doctor_id: Uuid, display_name: z.string() })),
      slots: z.array(z.object({ doctor_id: Uuid, start_at: IsoDateTime, end_at: IsoDateTime })),
    }),
  })
  .meta({ id: "SlotsResponse" });

/** GET /api/v1/appointments */
export const AppointmentsQuery = z.object({
  from: IsoDate,
  to: IsoDate.optional().describe("Defaults to `from`; at most 31 days after it."),
  patient_id: Uuid.optional(),
  doctor_id: Uuid.optional(),
});
export const AppointmentsResponse = z
  .object({ data: z.object({ appointments: z.array(Appointment) }) })
  .meta({ id: "AppointmentsResponse" });

/** POST /api/v1/appointments */
export const NewPatient = z
  .object({
    full_name: z.string().trim().min(1).max(120),
    phone: z.string().min(10).max(20).describe("An Indian mobile number."),
    date_of_birth: IsoDate.optional(),
    sex: z.enum(["male", "female", "other"]).optional(),
  })
  .strict()
  .meta({ id: "NewPatient" });
export const BookBody = z
  .object({
    doctor_id: Uuid,
    scheduled_at: IsoDateTime,
    duration_minutes: z.int().min(5).max(480).optional().describe("Defaults to the doctor's slot length."),
    patient_id: Uuid.optional(),
    new_patient: NewPatient.optional(),
  })
  .strict()
  .refine((b) => (b.patient_id === undefined) !== (b.new_patient === undefined), {
    message: "Send exactly one of patient_id and new_patient.",
  });
export const BookedAppointment = Appointment.extend({ patient_created: z.boolean() }).meta({ id: "BookedAppointment" });
export const BookResponse = z.object({ data: BookedAppointment }).meta({ id: "BookResponse" });

/** PATCH /api/v1/appointments/{id}: a reschedule or a cancel. */
export const RescheduleBody = z
  .object({ scheduled_at: IsoDateTime, expected_version: z.int().min(0) })
  .strict()
  .meta({ id: "Reschedule" });
export const CancelBody = z
  .object({
    status: z.literal("cancelled"),
    reason: z.enum(["patient_request", "other"]).optional(),
    expected_version: z.int().min(0),
  })
  .strict()
  .meta({ id: "Cancel" });
export const AppointmentPatchBody = z.union([RescheduleBody, CancelBody]);
export const AppointmentResponse = z.object({ data: Appointment }).meta({ id: "AppointmentResponse" });

/** POST /api/v1/patients/lookup: a read sent as POST so the number never appears in a URL or an access log. */
export const LookupBody = z.object({ mobile: z.string().min(10).max(20) }).strict();
export const LookupResponse = z
  .object({
    data: z.object({
      patients: z.array(
        z.object({
          id: Uuid,
          first_name: z.string(),
          last_initial: z.string().nullable(),
          birth_year: z.int().nullable(),
        }),
      ),
    }),
  })
  .meta({ id: "LookupResponse" });

export const AppointmentIdParam = z.object({ id: Uuid });

const READ_ERRORS: ApiErrorCode[] = ["INVALID_KEY", "SCOPE_DENIED", "CLINIC_LOCKED", "VALIDATION_FAILED", "RATE_LIMITED"];
const WRITE_ERRORS: ApiErrorCode[] = [...READ_ERRORS, "NOT_FOUND", "IDEMPOTENCY_MISMATCH", "SLOT_TAKEN", "SLOT_UNAVAILABLE"];

export interface ApiOperation {
  operationId: string;
  method: "get" | "post" | "patch";
  path: string;
  summary: string;
  scope: ApiScope;
  query?: z.ZodObject;
  pathParams?: z.ZodObject;
  body?: z.ZodType;
  /** Writes need an Idempotency-Key header (D-13). */
  idempotent: boolean;
  successStatus: 200 | 201;
  response: z.ZodType;
  errors: ApiErrorCode[];
}

/** The whole API v1 surface (D-9). The generator and the route handlers both read this list. */
export const API_OPERATIONS = {
  listSlots: {
    operationId: "listSlots",
    method: "get",
    path: "/api/v1/slots",
    summary: "Free appointment slots of one doctor or of every doctor, for 1 to 14 days.",
    scope: "slots:read",
    query: SlotsQuery,
    idempotent: false,
    successStatus: 200,
    response: SlotsResponse,
    errors: [...READ_ERRORS, "NOT_FOUND"],
  },
  listAppointments: {
    operationId: "listAppointments",
    method: "get",
    path: "/api/v1/appointments",
    summary: "The clinic's appointments on 1 to 31 days, optionally of one patient or one doctor.",
    scope: "appointments:read",
    query: AppointmentsQuery,
    idempotent: false,
    successStatus: 200,
    response: AppointmentsResponse,
    errors: READ_ERRORS,
  },
  bookAppointment: {
    operationId: "bookAppointment",
    method: "post",
    path: "/api/v1/appointments",
    summary: "Book an existing patient, or a new caller (name and mobile), into a free slot.",
    scope: "appointments:write",
    body: BookBody,
    idempotent: true,
    successStatus: 201,
    response: BookResponse,
    errors: WRITE_ERRORS,
  },
  updateAppointment: {
    operationId: "updateAppointment",
    method: "patch",
    path: "/api/v1/appointments/{id}",
    summary: "Reschedule an appointment to a free slot, or cancel it. expected_version must be the current version.",
    scope: "appointments:write",
    pathParams: AppointmentIdParam,
    body: AppointmentPatchBody,
    idempotent: true,
    successStatus: 200,
    response: AppointmentResponse,
    errors: [...WRITE_ERRORS, "ROW_CHANGED", "INVALID_STATE"],
  },
  lookupPatients: {
    operationId: "lookupPatients",
    method: "post",
    path: "/api/v1/patients/lookup",
    summary: "Patients of the clinic with this mobile number: id, first name, last initial and year of birth only.",
    scope: "patients:lookup",
    body: LookupBody,
    idempotent: false,
    successStatus: 200,
    response: LookupResponse,
    errors: READ_ERRORS,
  },
} as const satisfies Record<string, ApiOperation>;

export type ApiOperationId = keyof typeof API_OPERATIONS;
