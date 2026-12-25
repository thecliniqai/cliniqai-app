import "server-only";

import { cache } from "react";
import { createClient } from "@/lib/supabase/server";

/**
 * The clinic's own row with its versions (one statement), read once per page render with the caller's own session (RLS): the profile form, the
 * logo card and the reminder settings of Settings → Clinic each need part of it (latency lane: one `tenants` read instead of three). The caller
 * passes the tenant of its own guard; outside a render (a Server Action) nothing is kept and each call reads again.
 */
export const readClinicRow = cache(async (tenantId: string) => {
  const supabase = await createClient();
  return supabase.from("tenants").select("*, clinic_versions(domain, version)").eq("id", tenantId).single();
});
