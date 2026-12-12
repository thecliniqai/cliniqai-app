import "server-only";

import { assertPerm } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { dayWindowUtc, resolveTimeZone, todayInTz } from "@/lib/datetime";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * Missed appointment reminders (CLQ-16, PO 2026-12-11): the clinic's coming appointments (from the start of today, clinic zone) whose
 * automated reminder was not sent (skipped by the reminder limit, no consent, no mobile, a failed delivery, ...), so the desk can call the
 * patient. `appointments:view` (every clinic role); the tenant is the session's (`ctx`), every read filters on it and runs on the caller's
 * own client, so RLS decides what a row may hold (a patient the caller may not see is left out).
 *
 * Left out on purpose: reminders the clinic or the appointment made unnecessary (VISIT_CHANGED: moved, cancelled or missed; REMINDERS_OFF:
 * the clinic's switch; CANCELLED) and a locked clinic (CLINIC_LOCKED); appointments no longer booked or confirmed at the reminder's time;
 * appointments another reminder for the same time reached or is still reaching (a skipped 24 h reminder with a queued or sent 2 h one is
 * not missed); and restricted patients, whatever the skip reason: the patient is checked here with the rule of
 * private.patient_is_restricted, because the owner's RLS still shows a restricted patient and a reminder skipped before the restriction
 * carries another reason.
 */
export interface MissedReminder {
  visitId: string;
  patientId: string;
  patientName: string;
  phone: string | null;
  scheduledAt: string;
  reason: string;
}

const HIDDEN_REASONS = ["VISIT_CHANGED", "REMINDERS_OFF", "CANCELLED", "PATIENT_RESTRICTED", "CLINIC_LOCKED"] as const;
/** At most this many appointments are listed (the producer works at most 48 hours ahead, so the list is short in practice). */
export const MISSED_REMINDERS_LIMIT = 100;

type ReminderRow = { visit_id: string; scheduled_at: string; reason: string | null; updated_at: string };
type VisitRow = { id: string; patient_id: string; scheduled_at: string | null; status: string };
type PatientRow = {
  id: string;
  full_name: string;
  phone: string | null;
  status: string | null;
  erased_at: string | null;
  is_deleted: boolean;
};
/** The rule of private.patient_is_restricted (000178): restricted, erased or deleted. */
const isRestricted = (p: PatientRow) =>
  p.status === "restricted" || p.status === "erased" || p.erased_at !== null || p.is_deleted;
/** A reminder in these states reached the patient or is on its way (the row follows its queue row: queued covers pending and processing). */
const REACHED_STATUSES = ["queued", "sent"] as const;

export async function listMissedReminders(
  ctx: ServiceContext,
  now: Date = new Date(),
): Promise<{ ok: true; zone: string; items: MissedReminder[] } | { ok: false }> {
  assertPerm(ctx.roles, "appointments:view");
  const db = ctx.db;
  const { data: tenant } = await db.from("tenants").select("timezone").eq("id", ctx.tenantId).maybeSingle();
  const zone = resolveTimeZone((tenant as { timezone?: string | null } | null)?.timezone ?? null);
  const fromIso = dayWindowUtc(todayInTz(zone, now), zone).startIso;

  const fail = async (event: `${string}.${string}`, error: unknown) => {
    log.error({ event, code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return { ok: false as const };
  };

  const { data: reminders, error: rErr } = await db
    .from("appointment_reminders")
    .select("visit_id, scheduled_at, reason, updated_at")
    .eq("tenant_id", ctx.tenantId)
    .in("status", ["skipped", "cancelled", "failed"])
    .not("reason", "in", `(${HIDDEN_REASONS.join(",")})`)
    .gte("scheduled_at", fromIso)
    .order("scheduled_at", { ascending: true })
    .order("updated_at", { ascending: false })
    .limit(MISSED_REMINDERS_LIMIT * 2);
  if (rErr) return fail("schedule.missed_reminders.failed", rErr);

  // One line per appointment: the most recent outcome of its reminders for that time.
  const byVisit = new Map<string, ReminderRow>();
  for (const r of (reminders ?? []) as ReminderRow[]) {
    const key = `${r.visit_id}|${r.scheduled_at}`;
    if (!byVisit.has(key)) byVisit.set(key, r);
  }
  if (byVisit.size === 0) return { ok: true, zone, items: [] };

  // An appointment another reminder (the other window) reached or is still reaching for the same time is not missed.
  const { data: reached, error: sErr } = await db
    .from("appointment_reminders")
    .select("visit_id, scheduled_at")
    .eq("tenant_id", ctx.tenantId)
    .in("status", [...REACHED_STATUSES])
    .in("visit_id", [...new Set([...byVisit.values()].map((r) => r.visit_id))]);
  if (sErr) return fail("schedule.missed_reminders_reached.failed", sErr);
  for (const r of (reached ?? []) as { visit_id: string; scheduled_at: string }[]) {
    for (const [key, row] of byVisit) {
      if (row.visit_id === r.visit_id && Date.parse(row.scheduled_at) === Date.parse(r.scheduled_at)) byVisit.delete(key);
    }
  }
  const rows = [...byVisit.values()].slice(0, MISSED_REMINDERS_LIMIT);
  if (rows.length === 0) return { ok: true, zone, items: [] };

  const { data: visits, error: vErr } = await db
    .from("visits")
    .select("id, patient_id, scheduled_at, status")
    .eq("tenant_id", ctx.tenantId)
    .in("id", [...new Set(rows.map((r) => r.visit_id))]);
  if (vErr) return fail("schedule.missed_reminders_visits.failed", vErr);
  const visitById = new Map(((visits ?? []) as VisitRow[]).map((v) => [v.id, v]));

  const patientIds = [...new Set(((visits ?? []) as VisitRow[]).map((v) => v.patient_id))];
  const { data: patients, error: pErr } = patientIds.length
    ? await db
        .from("patients")
        .select("id, full_name, phone, status, erased_at, is_deleted")
        .eq("tenant_id", ctx.tenantId)
        .in("id", patientIds)
    : { data: [], error: null };
  if (pErr) return fail("schedule.missed_reminders_patients.failed", pErr);
  const patientById = new Map(((patients ?? []) as PatientRow[]).map((p) => [p.id, p]));

  const items: MissedReminder[] = [];
  for (const r of rows) {
    const visit = visitById.get(r.visit_id);
    if (!visit || (visit.status !== "booked" && visit.status !== "confirmed")) continue;
    if (!visit.scheduled_at || Date.parse(visit.scheduled_at) !== Date.parse(r.scheduled_at)) continue;
    const patient = patientById.get(visit.patient_id);
    if (!patient || isRestricted(patient)) continue;
    items.push({
      visitId: visit.id,
      patientId: patient.id,
      patientName: patient.full_name,
      phone: patient.phone,
      scheduledAt: visit.scheduled_at,
      reason: r.reason ?? "TYPE_UNKNOWN",
    });
  }
  return { ok: true, zone, items };
}
