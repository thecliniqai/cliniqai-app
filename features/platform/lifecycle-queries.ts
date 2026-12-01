import "server-only";

import { createClient } from "@/lib/supabase/server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * V2-13c 13C-04: the lifecycle queue read (`platform.lifecycle_queue`, closed keys): upcoming archives (notices, export, backup),
 * archived clinics and their purge eligibility, purge batches with their dry-run counts, deletion certificates. Clinic names and
 * counts only; no clinical value.
 */
export interface LifecycleQueue {
  archives: Array<{ tenantId: string; clinicName: string; expiredAt: string | null; archiveAt: string | null; notices: string[]; exportStatus: string | null; backup: string | null }>;
  purges: Array<{ tenantId: string; clinicName: string; archivedAt: string | null; purgeAt: string | null; deletionRequestedAt: string | null; purgeAfter: string | null; eligible: boolean; noticesOk: boolean; exportOk: boolean }>;
  batches: Array<{
    id: string;
    status: string;
    tenants: number;
    rows: number;
    dryRunAt: string;
    approvedAt: string | null;
    completedAt: string | null;
    override: boolean;
    backupOk: boolean;
    backupStatus: string | null;
    dropped: number;
    clinics: Array<{ tenantId: string; clinicName: string; rows: number; storageObjects: number; storageBytes: number; noticesOk: boolean; exportOk: boolean }>;
  }>;
  certificates: Array<{ id: string; tenantId: string; clinicName: string; purgedAt: string; counts: Record<string, number>; storageObjects: number; storageBytes: number; note: string }>;
}

const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
const n = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : 0);
const b = (v: unknown): boolean => v === true;
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Record<string, unknown>[]) : []);

export function parseLifecycleQueue(raw: unknown): LifecycleQueue {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    archives: list(r.archives).map((a) => ({
      tenantId: String(a.tenant_id),
      clinicName: s(a.clinic_name) ?? "",
      expiredAt: s(a.expired_at),
      archiveAt: s(a.archive_at),
      notices: Array.isArray(a.notices) ? a.notices.filter((x): x is string => typeof x === "string") : [],
      exportStatus: s(a.export),
      backup: s(a.backup),
    })),
    purges: list(r.purges).map((p) => ({
      tenantId: String(p.tenant_id),
      clinicName: s(p.clinic_name) ?? "",
      archivedAt: s(p.archived_at),
      purgeAt: s(p.purge_at),
      deletionRequestedAt: s(p.deletion_requested_at),
      purgeAfter: s(p.purge_after),
      eligible: b(p.eligible),
      noticesOk: b(p.notices_ok),
      exportOk: b(p.export_ok),
    })),
    batches: list(r.batches).map((x) => ({
      id: String(x.id),
      status: s(x.status) ?? "",
      tenants: n(x.tenants),
      rows: n(x.rows),
      dryRunAt: s(x.dry_run_at) ?? "",
      approvedAt: s(x.approved_at),
      completedAt: s(x.completed_at),
      override: b(x.override),
      backupOk: b(x.backup_ok),
      backupStatus: s(x.backup_status),
      dropped: Array.isArray(x.dropped) ? x.dropped.length : 0,
      clinics: list(x.clinics).map((c) => ({
        tenantId: String(c.tenant_id),
        clinicName: s(c.clinic_name) ?? "",
        rows: n(c.rows),
        storageObjects: n(c.storage_objects),
        storageBytes: n(c.storage_bytes),
        noticesOk: b(c.notices_ok),
        exportOk: b(c.export_ok),
      })),
    })),
    certificates: list(r.certificates).map((c) => ({
      id: String(c.id),
      tenantId: String(c.tenant_id),
      clinicName: s(c.clinic_name) ?? "",
      purgedAt: s(c.purged_at) ?? "",
      counts: Object.fromEntries(Object.entries((c.counts && typeof c.counts === "object" ? c.counts : {}) as Record<string, unknown>).map(([k, v]) => [k, n(v)])),
      storageObjects: n(c.storage_objects),
      storageBytes: n(c.storage_bytes),
      note: s(c.backup_retention_note) ?? "",
    })),
  };
}

export async function lifecycleQueue(): Promise<LifecycleQueue> {
  const { data, error } = await (await createClient()).rpc("platform_lifecycle_queue");
  if (error) {
    log.warn({ event: "platform.lifecycle_queue.failed", code: errorTag(error), requestId: await getRequestId() });
    throw new Error("The lifecycle queue could not be loaded.");
  }
  return parseLifecycleQueue(data);
}
