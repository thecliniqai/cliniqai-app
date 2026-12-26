import "server-only";

import { assertPerm } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { recordAudit } from "@/lib/audit/audit";
import { clientErrorMessage } from "@/lib/errors/client-message";
import { dayWindowUtc, resolveTimeZone, startOfMonthYmd, todayInTz } from "@/lib/datetime";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { DEFAULT_REMINDER_WINDOWS_H, reminderSettingsSchema, reminderWindows, type ReminderSettingsInput } from "./schema";

/**
 * Appointment reminders on the clinic settings page (V2-12A 12A-04; D-7, D-8, PO-8; CLQ-16). Owner and admin (`clinic:manage`); the tenant is
 * the session's. The reminders themselves are produced by the `reminder.scan` job (migration 000162); this is the clinic's switch, its windows
 * and the month's reminder limit.
 */
export interface ReminderSettings {
  enabled: boolean;
  /** One or two windows in hours before the appointment, largest first. */
  windows: number[];
  /**
   * CLQ-16: automated appointment reminders sent this calendar month (clinic zone) against the month's limit (the clinic's monthly limit
   * plus any extra reminders a platform admin added for this month). At the limit, reminders that come due are skipped; other messages go.
   */
  quota: { sent: number; limit: number; credits: number; reached: boolean; warning: boolean };
}

/** CLQ-16 (PO 2026-12-11): the default monthly limit (migration 000198), used when the clinic has no messaging config row. */
export const DEFAULT_REMINDER_LIMIT = 300;
/** CLQ-16: the share of the limit from which the clinic is warned (and the owner emailed once a month). */
export const REMINDER_WARNING_PERCENT = 80;

async function zoneOf(ctx: ServiceContext): Promise<string | null> {
  const { data } = await ctx.db.from("tenants").select("timezone").eq("id", ctx.tenantId).maybeSingle();
  return (data as { timezone?: string | null } | null)?.timezone ?? null;
}

/**
 * The clinic's settings and this month's reminder count: the rule of `private.reminders_sent_this_month` and
 * `private.reminder_month_limit` (migration 000198), read through RLS. `readZone` gives the clinic's zone when the caller already reads the
 * clinic row (Settings → Clinic); by default it is read here.
 */
export async function getReminderSettings(
  ctx: ServiceContext,
  readZone: () => PromiseLike<string | null> = () => zoneOf(ctx),
): Promise<ReminderSettings | null> {
  assertPerm(ctx.roles, "clinic:manage");
  const db = ctx.db;
  const [{ data: config, error: configError }, zone] = await Promise.all([
    db
      .from("tenant_messaging_config")
      .select("reminders_enabled, reminder_windows_h, monthly_quota, reminder_credits, reminder_credits_month")
      .eq("tenant_id", ctx.tenantId)
      .maybeSingle(),
    readZone(),
  ]);
  if (configError) {
    log.error({ event: "settings.reminders_read.failed", code: errorTag(configError), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return null;
  }
  const tz = resolveTimeZone(zone);
  const month = startOfMonthYmd(todayInTz(tz));
  const monthStart = dayWindowUtc(month, tz).startIso;
  // Accepted this month plus claimed and in flight (processing), as the sending rule counts them.
  const [accepted, inFlight] = await Promise.all([
    db
      .from("communication_queue")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantId)
      .eq("message_type", "appointment_reminder")
      .in("status", ["sent", "delivered", "read"])
      .gte("sent_at", monthStart),
    db
      .from("communication_queue")
      .select("id", { count: "exact", head: true })
      .eq("tenant_id", ctx.tenantId)
      .eq("message_type", "appointment_reminder")
      .eq("status", "processing")
      .gte("updated_at", monthStart),
  ]);
  const countError = accepted.error ?? inFlight.error;
  const count = countError ? null : (accepted.count ?? 0) + (inFlight.count ?? 0);
  if (countError) {
    log.error({ event: "settings.reminders_quota.failed", code: errorTag(countError), requestId: await getRequestId(), tenantId: ctx.tenantId });
  }
  const row = config as {
    reminders_enabled: boolean;
    reminder_windows_h: number[];
    monthly_quota: number;
    reminder_credits: number;
    reminder_credits_month: string | null;
  } | null;
  const credits = row && row.reminder_credits_month === month ? row.reminder_credits : 0;
  const limit = (row?.monthly_quota ?? DEFAULT_REMINDER_LIMIT) + credits;
  const sent = count ?? 0;
  const windows = (row?.reminder_windows_h ?? [...DEFAULT_REMINDER_WINDOWS_H]).slice().sort((a, b) => b - a);
  const known = !countError;
  return {
    enabled: row?.reminders_enabled ?? true,
    windows,
    quota: {
      sent,
      limit,
      credits,
      reached: known && sent >= limit,
      warning: known && sent < limit && sent * 100 >= limit * REMINDER_WARNING_PERCENT,
    },
  };
}

export type UpdateReminderSettingsResult =
  | { success: true; settings: { enabled: boolean; windows: number[] } }
  | { success: false; error: string; fieldErrors?: Record<string, string[]> };

export async function updateReminderSettings(ctx: ServiceContext, input: ReminderSettingsInput): Promise<UpdateReminderSettingsResult> {
  try {
    assertPerm(ctx.roles, "clinic:manage");
    const parsed = reminderSettingsSchema.safeParse(input);
    if (!parsed.success) {
      const fieldErrors: Record<string, string[]> = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0]?.toString() || "form";
        (fieldErrors[field] ??= []).push(issue.message);
      }
      return { success: false, error: parsed.error.issues[0]?.message ?? "Check the reminder settings.", fieldErrors };
    }
    const windows = reminderWindows(parsed.data);
    // One row per clinic (unique tenant_id); RLS lets clinic:manage insert and update it.
    const { error } = await ctx.db
      .from("tenant_messaging_config")
      .upsert(
        { tenant_id: ctx.tenantId, reminders_enabled: parsed.data.reminders_enabled, reminder_windows_h: windows, updated_at: new Date().toISOString() },
        { onConflict: "tenant_id" }
      );
    if (error) {
      log.error({ event: "settings.reminders_update.failed", code: errorTag(error), requestId: await getRequestId(), tenantId: ctx.tenantId });
      return { success: false, error: "Couldn't save the reminder settings. Try again." };
    }
    await recordAudit(ctx, {
      action: "clinic.settings.update",
      entityType: "clinic",
      entityId: ctx.tenantId,
      metadata: { fields_changed: ["reminder_settings"] },
    });
    return { success: true, settings: { enabled: parsed.data.reminders_enabled, windows } };
  } catch (err: unknown) {
    return { success: false, error: clientErrorMessage(err, "Couldn't save the reminder settings. Try again.", "settings.reminders_update.failed") };
  }
}
