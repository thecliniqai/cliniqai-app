import { withApi, queryObject } from "@/lib/api/with-api";
import { SlotsQuery } from "@/lib/api/contracts/resources";

/** GET /api/v1/slots (scope slots:read): free slots, one RPC (`api_v1_slots`, 12A-05). */
export async function GET(req: Request): Promise<Response> {
  return withApi(req, "listSlots", async () => {
    const q = SlotsQuery.safeParse(queryObject(req));
    if (!q.success) return null;
    return {
      rpc: "api_v1_slots",
      args: { p_doctor_id: q.data.doctor_id ?? null, p_from: q.data.from, p_to: q.data.to ?? null },
    };
  });
}
