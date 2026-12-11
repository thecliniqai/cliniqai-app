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
 * Appointment reminders on the clinic settings page (V2-12A 12A-04; D-7, D-8, PO-8). Owner and admin (`clinic:manage`); the tenant is the
 * session's. The reminders themselves are produced by the `reminder.scan` job (migration 000162); this is the clinic's switch, its windows
 * and the D-8 quota notice.
 */
export interface ReminderSettings {
  enabled: boolean;
  /** One or two windows in hours before the appointment, largest first. */
  windows: number[];
  /** D-8: WhatsApp/SMS messages sent this calendar month (clinic zone) against the fair-use quota; at the quota reminders stop. */
  quota: { sent: number; limit: number; reached: boolean };
}

const DEFAULT_QUOTA = 200;

/** The clinic's settings and this month's count (the rule of `private.messages_sent_this_month`, read through RLS). */
export async function getReminderSettings(ctx: ServiceContext): Promise<ReminderSettings | null> {
  assertPerm(ctx.roles, "clinic:manage");
  const db = ctx.db;
  const [{ data: config, error: configError }, { data: tenant }] = await Promise.all([
    db
      .from("tenant_messaging_config")
      .select("reminders_enabled, reminder_windows_h, monthly_quota")
      .eq("tenant_id", ctx.tenantId)
      .maybeSingle(),
    db.from("tenants").select("timezone").eq("id", ctx.tenantId).maybeSingle(),
  ]);
  if (configError) {
    log.error({ event: "settings.reminders_read.failed", code: errorTag(configError), requestId: await getRequestId(), tenantId: ctx.tenantId });
    return null;
  }
  const tz = resolveTimeZone((tenant as { timezone?: string | null } | null)?.timezone ?? null);
  const monthStart = dayWindowUtc(startOfMonthYmd(todayInTz(tz)), tz).startIso;
  const lookback = new Date(Date.parse(monthStart) - 90 * 86_400_000).toISOString();
  const { count, error: countError } = await db
    .from("communication_queue")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", ctx.tenantId)
    .in("channel", ["whatsapp", "sms"])
    .in("status", ["sent", "delivered", "read"])
    .gte("created_at", lookback)
    .gte("sent_at", monthStart);
  if (countError) {
    log.error({ event: "settings.reminders_quota.failed", code: errorTag(countError), requestId: await getRequestId(), tenantId: ctx.tenantId });
  }
  const row = config as { reminders_enabled: boolean; reminder_windows_h: number[]; monthly_quota: number } | null;
  const limit = row?.monthly_quota ?? DEFAULT_QUOTA;
  const sent = count ?? 0;
  const windows = (row?.reminder_windows_h ?? [...DEFAULT_REMINDER_WINDOWS_H]).slice().sort((a, b) => b - a);
  return { enabled: row?.reminders_enabled ?? true, windows, quota: { sent, limit, reached: !countError && sent >= limit } };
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
