import "server-only";

import { z } from "zod";
import { DEFAULT_VISIT_DURATION_MINUTES, visitDurationSchema } from "./duration";
import { assertPerm, hasRole, parseRoleSet } from "@/lib/permissions";
import { isDirectoryDoctor } from "@/features/staff/doctors";
import type { ServiceContext } from "@/lib/auth/context";
import { memberOfTenant, patientInTenant } from "@/lib/auth/tenant-refs";
import { isDateOnly } from "@/lib/utils/filter-values";
import { dayWindowUtc } from "@/lib/datetime";
import { getTenantTimeZone } from "@/lib/datetime/server";
import { Visit } from "@/lib/db/types";
import { ActiveDoctorOption } from "./schema";
import { recordVitalsInputSchema, type RecordVitalsInput, type Vitals } from "@/features/consultation/schema";
import { errorTag, log, logWord } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { clientErrorMessage } from "@/lib/errors/client-message";
import { mapDbError, type DbErrorLike } from "@/lib/db/errors";
import { isDeadlock, retryOnDeadlock } from "@/lib/db/retry";
import type { AppErrorCode } from "@/lib/errors/app-error";

// Visit use-cases. The acting tenant and user come only from `ctx` (ADR-0005 D1); each use-case checks the same
// permission its server action checked before the move, so service→service chains are checked too.

/**
 * The reason a visit insert carries when the doctor's slot was taken between the slot check and the insert: the
 * `visits_no_double_booking` exclusion constraint (V2-05 05-08, DB-08) refuses a second overlapping, non-overbooked
 * scheduled visit with SQLSTATE 23P01, which `mapDbError` maps to CONFLICT with the constraint name as the reason.
 */
export const SLOT_TAKEN_REASON = "VISITS_NO_DOUBLE_BOOKING";
export const SLOT_TAKEN_MESSAGE =
  "This slot was just booked for the doctor. Pick another time, or confirm the overbooking.";

/**
 * True when a visit write was refused because the doctor's slot is taken ({@link SLOT_TAKEN_REASON}). A deadlock (40P01)
 * that survived the one {@link retryOnDeadlock} retry counts as taken too: only a concurrent write of an overlapping slot
 * produces one on a slot write, and that write went on (V2-05 05-11c).
 */
export function isSlotTakenError(err: DbErrorLike | null | undefined): boolean {
  return isDeadlock(err) || mapDbError(err).reason === SLOT_TAKEN_REASON;
}

export type GetVisitsResult =
  | { success: true; visits: Visit[] }
  | { success: false; error: string };

export async function getVisitsForDate(
  ctx: ServiceContext,
  dateStr: string,
  doctorId?: string
): Promise<GetVisitsResult> {
  const supabase = ctx.db;

  try {
    assertPerm(ctx.roles, "appointments:view");
    const session = ctx;

    // The date is interpolated into a PostgREST filter string below, so only YYYY-MM-DD is accepted.
    if (!isDateOnly(dateStr)) {
      return { success: false, error: "Failed to load visits for the selected date." };
    }

    // The clinic day in the tenant's zone, half-open (V2-03 03-05): a 02:00 IST visit belongs to its IST date.
    const { startIso: startOfDay, endIsoExclusive: endOfDay } = dayWindowUtc(
      dateStr,
      await getTenantTimeZone(supabase, session.tenantId)
    );

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const query = (supabase.from("visits") as any) // nosemgrep: postgrest-or-interpolation -- ISO instants computed by dayWindowUtc from a checked date
      .select("*, patients(full_name, phone, age, date_of_birth)")
      .eq("tenant_id", session.tenantId)
      .or(`and(scheduled_at.gte.${startOfDay},scheduled_at.lt.${endOfDay}),and(scheduled_at.is.null,created_at.gte.${startOfDay},created_at.lt.${endOfDay})`);

    let data: Visit[] | null = null;
    let error: { message: string } | null = null;

    if (doctorId) {
      const res = await query.eq("doctor_id", doctorId).order("scheduled_at", { ascending: true, nullsFirst: false });
      data = res.data;
      error = res.error;
    } else {
      const res = await query.order("scheduled_at", { ascending: true, nullsFirst: false });
      data = res.data;
      error = res.error;
    }

    if (error) {
      log.error({ event: "visits.list_query.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to load visits for the selected date." };
    }

    return { success: true, visits: (data as Visit[]) || [] };
  } catch (err: unknown) {
    return {
      success: false,
      error: clientErrorMessage(err, "Failed to fetch visits.", "visits.get_visits_for_date.failed"),
    };
  }
}

/**
 * Retrieves the list of active doctors in the clinic for filter dropdowns.
 */
export async function getActiveClinicDoctors(ctx: ServiceContext): Promise<ActiveDoctorOption[]> {
  const supabase = ctx.db;

  try {
    assertPerm(ctx.roles, "appointments:view");
    const session = ctx;

    // V2-08 R-2, CLQ-19 D1: a member holding doctor, or the owner when the owner practises. The admin role alone is never offered.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: tenant } = await (supabase.from("tenants") as any)
      .select("owner_is_practicing_doctor")
      .eq("id", session.tenantId)
      .single();
    const ownerPracticing = tenant?.owner_is_practicing_doctor ?? true;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: allRows, error } = await (supabase.from("memberships") as any)
      .select("id, user_id, full_name, qualifications, default_specialty, roles")
      .eq("tenant_id", session.tenantId)
      .eq("status", "active")
      // CLQ-19: anyone HOLDING doctor (with any other roles), or the owner (filtered below by the practising setting).
      .overlaps("roles", ["doctor", "owner"])
      .order("created_at", { ascending: true });

    if (error || !allRows) {
      log.error({ event: "visits.doctors_query.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return [];
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = allRows.filter((r: any) => isDirectoryDoctor(parseRoleSet(r.roles) ?? [], ownerPracticing));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return rows.map((r: any) => ({
      id: r.id,
      user_id: r.user_id,
      full_name: r.full_name || (hasRole(parseRoleSet(r.roles) ?? [], "doctor") ? "Doctor" : "Clinic Doctor"),
      qualifications: r.qualifications || null,
      specialty: r.default_specialty || null,
    }));
  } catch (err: unknown) {
    log.error({ event: "visits.doctors.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return [];
  }
}

export type RecordVisitVitalsResult = { success: true; vitals: Vitals } | { success: false; error: string };

/** The answer of `public.record_vitals` (migration 000201): the visit and the stored reading after the merge. */
const recordVitalsRpcResultSchema = z.object({
  visit_id: z.string(),
  vitals: z.record(z.string(), z.unknown()),
});

/**
 * Records or updates triage vitals on an active or waiting visit record ("vitals:edit": nurses, doctors, owners).
 * The recorder is always the session user: `recorded_by` is not part of the input (ADR-0005 D1, SEC-02).
 *
 * V2-14 (09B S-3, migration 000201): one definer command, `public.record_vitals`, does the write. It checks the active
 * clinic and vitals:edit, the vitalsSchema ranges, merges what was sent into the stored reading (V2-08 08-06a A-1: a null
 * keeps the stored value), recomputes the BMI from the merged weight and height, sets the recorder to the session user and
 * writes the `vitals.record` audit row, all in one transaction. `authenticated` no longer holds UPDATE (vitals) on
 * clinical_notes, so the recorder and the ranges cannot be bypassed with a direct PATCH.
 */
export async function recordVisitVitals(
  ctx: ServiceContext,
  visitId: string,
  vitalsInput: RecordVitalsInput
): Promise<RecordVisitVitalsResult> {
  try {
    assertPerm(ctx.roles, "vitals:edit");

    // Validate vitals schema (a caller-sent recorded_by is stripped here; the command ignores one too)
    const parseResult = recordVitalsInputSchema.safeParse(vitalsInput);
    if (!parseResult.success) {
      return {
        success: false,
        error: parseResult.error.issues[0]?.message || "Invalid vitals data.",
      };
    }

    // Only the fields the caller filled: an empty form field keeps its stored value (A-1).
    const sent = Object.fromEntries(Object.entries(parseResult.data).filter(([, value]) => value !== null && value !== undefined));

    const { data, error } = await ctx.db.rpc("record_vitals", {
      p_tenant_id: ctx.tenantId,
      p_visit_id: visitId,
      p_vitals: sent,
    });
    if (error) {
      const mapped = mapDbError(error as DbErrorLike);
      if (mapped.code === "FORBIDDEN" || mapped.code === "NOT_FOUND" || mapped.code === "VALIDATION_FAILED") {
        log.warn({ event: "visits.vitals_update.refused", reason: logWord(mapped.reason ?? mapped.code), requestId: await getRequestId(), tenantId: ctx.tenantId });
        return { success: false, error: mapped.message };
      }
      log.error({ event: "visits.vitals_update.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to record patient vitals." };
    }
    const parsed = recordVitalsRpcResultSchema.safeParse(data);
    if (!parsed.success) {
      log.error({ event: "visits.vitals_update.failed", code: "result_shape", requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Failed to record patient vitals." };
    }
    const vitalsToSave = parsed.data.vitals as Vitals;

    return { success: true, vitals: vitalsToSave };
  } catch (err: unknown) {
    log.error({ event: "visits.vitals.failed", code: errorTag(err), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return {
      success: false,
      error: clientErrorMessage(err, "Failed to record patient vitals."),
    };
  }
}
