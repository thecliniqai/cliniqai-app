import { withApi, jsonBody, queryObject } from "@/lib/api/with-api";
import { AppointmentsQuery, BookBody } from "@/lib/api/contracts/resources";

/** GET /api/v1/appointments (scope appointments:read): one RPC (`api_v1_appointments_list`, 12A-05). */
export async function GET(req: Request): Promise<Response> {
  return withApi(req, "listAppointments", async () => {
    const q = AppointmentsQuery.safeParse(queryObject(req));
    if (!q.success) return null;
    return {
      rpc: "api_v1_appointments_list",
      args: {
        p_from: q.data.from,
        p_to: q.data.to ?? null,
        p_patient_id: q.data.patient_id ?? null,
        p_doctor_id: q.data.doctor_id ?? null,
      },
    };
  });
}

/** POST /api/v1/appointments (scope appointments:write, Idempotency-Key required): `api_v1_book`. */
export async function POST(req: Request): Promise<Response> {
  return withApi(req, "bookAppointment", async () => {
    const b = BookBody.safeParse(await jsonBody(req));
    if (!b.success) return null;
    return {
      rpc: "api_v1_book",
      args: {
        p_doctor_id: b.data.doctor_id,
        p_scheduled_at: b.data.scheduled_at,
        p_duration_minutes: b.data.duration_minutes ?? null,
        p_patient_id: b.data.patient_id ?? null,
        p_new_patient: b.data.new_patient ?? null,
      },
    };
  });
}
