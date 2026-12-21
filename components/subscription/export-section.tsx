import "server-only";

import { createClient } from "@/lib/supabase/server";
import { formatIstDateTime } from "@/components/subscription/access-page-shell";
import { ExportPanel, type ExportRow } from "@/components/subscription/export-panel";
import { DeleteClinic } from "@/components/subscription/delete-clinic";

/**
 * V2-13c 13C-03: the owner's export section (server half): the clinic's last exports through RLS (`tenant_exports_select`,
 * billing helper), then the client panel. Rendered for the owner only by /settings/plan and /billing/locked.
 */
export async function ExportSection() {
  const db = await createClient();
  const { data } = await db
    .from("tenant_exports")
    .select("id, status, created_at, expires_at, parts")
    .order("created_at", { ascending: false })
    .limit(5);
  const rows: ExportRow[] = (data ?? []).map((r) => ({
    id: r.id,
    status: r.status as ExportRow["status"],
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    parts: Array.isArray(r.parts)
      ? (r.parts as Array<{ name?: unknown; bytes?: unknown }>).flatMap((p) =>
          typeof p?.name === "string" ? [{ name: p.name, bytes: typeof p.bytes === "number" ? p.bytes : 0 }] : [],
        )
      : [],
  }));
  const formatDate = Object.fromEntries(
    rows.flatMap((r) => [[r.id, formatIstDateTime(r.createdAt)], ...(r.expiresAt ? [[`${r.id}:expires`, formatIstDateTime(r.expiresAt)]] : [])]),
  );
  return <ExportPanel exports={rows} formatDate={formatDate} />;
}

/** V2-13c 13C-04 (T12): the owner's deletion request (server half): the clinic's name and any pending request, through RLS. */
export async function DeleteClinicSection({ tenantId }: { tenantId: string }) {
  const db = await createClient();
  const [{ data: tenant }, { data: request }] = await Promise.all([
    db.from("tenants").select("name").eq("id", tenantId).maybeSingle<{ name: string }>(),
    db.from("tenant_deletion_requests").select("purge_after").eq("tenant_id", tenantId).maybeSingle<{ purge_after: string }>(),
  ]);
  if (!tenant) return null;
  return <DeleteClinic clinicName={tenant.name} requestedPurgeAfter={request ? formatIstDateTime(request.purge_after) : null} />;
}
