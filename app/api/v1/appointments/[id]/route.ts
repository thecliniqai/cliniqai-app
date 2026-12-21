import { withApi, jsonBody } from "@/lib/api/with-api";
import { AppointmentIdParam, AppointmentPatchBody } from "@/lib/api/contracts/resources";

/**
 * PATCH /api/v1/appointments/{id} (scope appointments:write, Idempotency-Key required): a reschedule
 * (`{ scheduled_at, expected_version }` -> `api_v1_reschedule`) or a cancel (`{ status: "cancelled", reason?,
 * expected_version }` -> `api_v1_cancel`). Another clinic's id answers 404.
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return withApi(req, "updateAppointment", async () => {
    const p = AppointmentIdParam.safeParse(await params);
    const b = AppointmentPatchBody.safeParse(await jsonBody(req));
    if (!p.success || !b.success) return null;
    if ("status" in b.data) {
      return {
        rpc: "api_v1_cancel",
        args: { p_appointment_id: p.data.id, p_expected_version: b.data.expected_version, p_reason: b.data.reason ?? "patient_request" },
      };
    }
    return {
      rpc: "api_v1_reschedule",
      args: { p_appointment_id: p.data.id, p_scheduled_at: b.data.scheduled_at, p_expected_version: b.data.expected_version },
    };
  });
}
