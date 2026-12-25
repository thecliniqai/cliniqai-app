import "server-only";

import { requestMemo } from "@/lib/auth/request-memo";
import { createClient } from "@/lib/supabase/server";

/**
 * The consult's one read (`public.consult_screen`, V2-09e 09E-05), once per request. The layout starts it beside its own "is this visit visible" check, so a
 * full load of a consult does not make the two one after the other; the page takes the same answer. The caller has checked `consultations:view` first; the
 * read is on the user's own client (RLS applies) and the function answers NULL for a visit the caller cannot read. It changes nothing in the database.
 */
export function readConsultScreen(tenantId: string, visitId: string): Promise<{ data: unknown; error: { code?: string; message?: string } | null }> {
  return requestMemo(`consult-screen:${tenantId}:${visitId}`, async () => {
    const supabase = await createClient();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc("consult_screen", { p_tenant_id: tenantId, p_visit_id: visitId });
    return { data, error };
  });
}
