import { withApi, jsonBody } from "@/lib/api/with-api";
import { LookupBody } from "@/lib/api/contracts/resources";

/**
 * POST /api/v1/patients/lookup (scope patients:lookup, D-12): id, first name, last initial and year of birth of the
 * clinic's patients with this mobile number (`api_v1_patient_lookup`). A read sent as POST so the number is never part
 * of a URL (access logs, proxies); it changes nothing, so it takes no Idempotency-Key.
 */
export async function POST(req: Request): Promise<Response> {
  return withApi(req, "lookupPatients", async () => {
    const b = LookupBody.safeParse(await jsonBody(req));
    if (!b.success) return null;
    return { rpc: "api_v1_patient_lookup", args: { p_mobile: b.data.mobile } };
  });
}
