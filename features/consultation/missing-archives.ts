import "server-only";

import type { ServiceContext } from "@/lib/auth/context";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { hasPerm } from "@/lib/permissions";

/** How far back the repair looks, and how old a signature must be (a sign-off's own archive runs first). */
const LOOK_BACK_DAYS = 30;
const MIN_AGE_MS = 60_000;
const BATCH = 3;
/** After a failure one instance leaves the visit alone for this long, doubling each time up to a day: an archive that cannot be made is not rendered on every check. */
const RETRY_MS = 30 * 60_000;
const RETRY_MAX_MS = 24 * 60 * 60_000;
const MAX_REMEMBERED = 1_000;
/** The most visits left out of one query (they travel in its address). */
const MAX_SKIPPED = 100;
/** The members whose repair is running in this instance: checks that overlap (two tabs, a resume beside the timer) do not draw the same PDFs twice. */
const running = new Set<string>();
const failures = new Map<string, { userId: string; signedAt: string; times: number; until: number }>();

export interface ArchiveRepair {
  archived: number;
  failed: number;
}

/**
 * Repairs the prescription archives a stopped server left out (the archive runs after the answer, `lib/after-response.ts`): the calling doctor's own signed
 * visits of the last {@link LOOK_BACK_DAYS} days whose prescription has no archived PDF, newest first (a patient may be waiting for that link), a few at a
 * time. Only the signer may archive (ruling R-A, enforced by the database), so it runs on the signer's own session, from the check every open app makes on
 * load and every 5 minutes (`/api/session-status`), after that check's answer. Visits that failed recently are left out of the query, so they never take
 * the place of the others. The PDF renderer is loaded only when there is something to archive. Idempotent: it calls the one archive function.
 */
export async function archiveMissingPrescriptionPdfs(ctx: ServiceContext, now: number = Date.now()): Promise<ArchiveRepair> {
  const result: ArchiveRepair = { archived: 0, failed: 0 };
  if (!hasPerm(ctx.roles, "consultations:edit")) return result;
  const member = `${ctx.tenantId}:${ctx.userId}`;
  if (running.has(member)) return result;
  running.add(member);
  try {
    return await repair(ctx, now, result);
  } finally {
    running.delete(member);
  }
}

async function repair(ctx: ServiceContext, now: number, result: ArchiveRepair): Promise<ArchiveRepair> {
  const waiting = [...failures]
    .filter(([, f]) => f.userId === ctx.userId && f.until > now)
    // The query answers the newest first, so the newest of them are the ones that would stand in its way.
    .sort(([, a], [, b]) => b.signedAt.localeCompare(a.signedAt))
    .map(([visitId]) => visitId);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (ctx.db.from("visits") as any)
    .select("id, signed_at, prescriptions!inner(id)")
    .eq("tenant_id", ctx.tenantId)
    .eq("signed_by", ctx.userId)
    .eq("status", "completed")
    .gte("signed_at", new Date(now - LOOK_BACK_DAYS * 86_400_000).toISOString())
    .lte("signed_at", new Date(now - MIN_AGE_MS).toISOString())
    .not("prescriptions.signed_at", "is", null)
    .is("prescriptions.pdf_sha256", null)
    .is("prescriptions.pdf_storage_path", null);
  // Ids this function itself read from the database, never input.
  if (waiting.length > 0) query = query.not("id", "in", `(${waiting.slice(0, MAX_SKIPPED).join(",")})`);
  const { data, error } = await query.order("signed_at", { ascending: false }).limit(BATCH);
  if (error || !Array.isArray(data)) {
    log.warn({ event: "consultation.rx_pdf_repair.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { archived: 0, failed: 1 };
  }
  const due = (data as { id: string; signed_at: string }[]).filter(({ id }) => !waiting.includes(id));
  if (due.length === 0) return result;

  const { archiveSealedPrescriptionPdf } = await import("./service");
  for (const { id, signed_at: signedAt } of due) {
    const outcome = await archiveSealedPrescriptionPdf(ctx, id);
    if (outcome === "archived") {
      result.archived += 1;
      failures.delete(id);
      continue;
    }
    if (outcome === "failed") result.failed += 1;
    // "Not needed" for a visit the query found (an older header without a PDF, a print variant) will not change by asking again: it waits as a failure does.
    const times = (failures.get(id)?.times ?? 0) + 1;
    if (failures.size >= MAX_REMEMBERED) failures.clear();
    failures.set(id, { userId: ctx.userId, signedAt, times, until: now + Math.min(RETRY_MS * 2 ** (times - 1), RETRY_MAX_MS) });
  }
  const line = { requestId: await getRequestId(), tenantId: ctx.tenantId };
  if (result.archived > 0) log.info({ event: "consultation.rx_pdf_repair.archived", count: result.archived, ...line });
  if (result.failed > 0) log.warn({ event: "consultation.rx_pdf_repair.still_missing", count: result.failed, ...line });
  return result;
}
