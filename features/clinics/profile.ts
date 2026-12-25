"use server";

import { parseVersionRows, type Versions } from "@/lib/live/domains";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { requirePermission } from "@/lib/permissions/guards";
import { recordAudit } from "@/lib/audit/audit";
import { Tenant } from "@/lib/db/types";

import { readClinicRow } from "./clinic-row";
import { DEFAULT_SPECIALTY, SPECIALTY_COMING_SOON_MESSAGE, SPECIALTY_NOT_AVAILABLE, normaliseEnabled } from "./specialties";
import { clinicSpecialtiesSchema } from "@/features/settings/schema";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { clientErrorMessage } from "@/lib/errors/client-message";
import { isIanaZoneName } from "@/lib/datetime";
import { markAction } from "@/lib/observability/db-timing";

const updateProfileSchema = z.object({
  name: z.string().min(2, "Clinic name must be at least 2 characters."),
  address: z.string().optional().nullable(),
  specialties: clinicSpecialtiesSchema,
  timezone: z.string().default("Asia/Kolkata").refine(isIanaZoneName, "Enter a time zone name such as Asia/Kolkata."),
  working_hours: z.record(
    z.string(),
    z.object({
      open: z.string(),
      close: z.string(),
      closed: z.boolean().optional(),
    })
  ).default({}),
});

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

export async function getClinicProfile(): Promise<Tenant | null> {
  await markAction("clinics_profile.get_clinic_profile");
  const supabase = await createClient();
  const session = await requirePermission(supabase, "clinic:view");

  const { data, error } = await supabase
    .from("tenants")
    .select("*")
    .eq("id", session.tenantId)
    .single();

  if (error || !data) {
    return null;
  }

  return data as Tenant;
}

export async function getClinicProfileWithMembership(): Promise<{
  tenant: Tenant | null;
  membership: any | null;
  /** The clinic versions of the same statement as the clinic row (09E-06: the basis of the "Changed on another device" notice); null when not readable. */
  versions: Versions | null;
  /** CLQ-18: the specialities released platform-wide (the picker offers only these; general physician when the list cannot be read). */
  enabledSpecialties: string[];
}> {
  await markAction("clinics_profile.get_clinic_profile_with_membership");
  const supabase = await createClient();
  const session = await requirePermission(supabase, "clinic:view");

  // V2-09e 09E-06 (R-9): the clinic row and the caller's own membership are independent: one round trip.
  const [{ data: tenant }, { data: member }, enabled] = await Promise.all([
    // The clinic's versions ride on the same statement (an embed; no call of their own); the page's other cards share the read.
    readClinicRow(session.tenantId),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase.from("memberships") as any).select("*").eq("tenant_id", session.tenantId).eq("user_id", session.userId).maybeSingle(),
    // CLQ-18: platform-wide, no tenant data; independent of the two reads above.
    supabase.rpc("enabled_specialties"),
  ]);

  const { clinic_versions: versionRows, ...clinic } = (tenant ?? {}) as Record<string, unknown>;
  return {
    tenant: tenant ? (clinic as unknown as Tenant) : null,
    membership: member || null,
    versions: parseVersionRows(versionRows),
    enabledSpecialties: enabled.error || !Array.isArray(enabled.data) ? [DEFAULT_SPECIALTY] : normaliseEnabled(enabled.data),
  };
}

export type UpdateProfileResult =
  | { success: true; tenant: Tenant }
  | { success: false; error: string };

export async function updateClinicProfile(input: UpdateProfileInput): Promise<UpdateProfileResult> {
  await markAction("clinics_profile.update_clinic_profile");
  const parseResult = updateProfileSchema.safeParse(input);
  if (!parseResult.success) {
    return {
      success: false,
      error: parseResult.error.issues[0]?.message ?? "Invalid input",
    };
  }

  const supabase = await createClient();

  try {
    const session = await requirePermission(supabase, "clinic:manage", "full", { sensitive: "clinic_settings.profile" });

    const { data, error } = await (supabase.from("tenants") as any)
      .update({
        name: parseResult.data.name.trim(),
        address: parseResult.data.address?.trim() ?? null,
        specialties: parseResult.data.specialties,
        timezone: parseResult.data.timezone,
        working_hours: parseResult.data.working_hours,
        updated_at: new Date().toISOString(),
      })
      .eq("id", session.tenantId)
      .select("*")
      .single();

    // CLQ-18: the gate trigger (000197) refuses an added speciality that is not released.
    if (error?.code === "P0001" && error.message === SPECIALTY_NOT_AVAILABLE) {
      return { success: false, error: SPECIALTY_COMING_SOON_MESSAGE };
    }
    if (error || !data) {
      log.error({ event: "clinics.profile_update.failed", code: errorTag(error), requestId: await getRequestId() });
      return { success: false, error: "Unable to update clinic profile." };
    }

    // Record audit trail for admin configuration change
    await recordAudit({ ...session, db: supabase }, {
      action: "clinic.profile.update",
      entityType: "clinic",
      entityId: session.tenantId,
      metadata: {
        fields_changed: ["name", "address", "specialties", "timezone"],
      },
    });

    return { success: true, tenant: data as Tenant };
  } catch (err: unknown) {
    return {
      success: false,
      error: clientErrorMessage(err, "Failed to update profile.", "clinics.update_clinic_profile.failed"),
    };
  }
}
