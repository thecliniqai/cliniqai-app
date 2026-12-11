"use client";

import React, { useState, useTransition } from "react";
import Link from "next/link";
import { BellRing, Save } from "lucide-react";
import { updateReminderSettings, type ReminderSettings } from "@/features/settings/actions";
import { REMINDER_WINDOW_MAX_HOURS, REMINDER_WINDOW_MIN_HOURS } from "@/features/settings/schema";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

/**
 * "Appointment reminders" (V2-12A 12A-04; D-7, D-8, PO-8; CLQ-16): the clinic's switch and its one or two reminder windows (hours before the
 * appointment). Reminders go on WhatsApp only to patients who agreed to them and wait out the clinic's quiet hours. CLQ-16: the card shows
 * this month's appointment reminders against the month's limit (only automated appointment reminders count), says that at the limit the
 * reminders that come due are skipped (not sent later) while other messages still go, warns from 80 % and links the missed-reminder list.
 * Owner and admin (`clinic:manage`).
 */
export const QUOTA_REACHED_TEXT = (limit: number) =>
  `This month's appointment reminder limit (${limit}) is reached. Reminders that come due are skipped until next month and are not sent later. Booking confirmations, receipts and other messages still go.`;
export const QUOTA_WARNING_TEXT = (sent: number, limit: number) =>
  `${sent} of ${limit} appointment reminders used this month. At the limit, reminders that come due are skipped; other messages still go.`;
export const QUOTA_USAGE_TEXT = (sent: number, limit: number, credits: number) =>
  `This month: ${sent} of ${limit} appointment reminders sent${credits > 0 ? ` (includes ${credits} extra for this month)` : ""}. ` +
  "Only automated appointment reminders count. At the limit, reminders that come due are skipped, not sent later; booking confirmations, receipts and other messages still go.";
export const MISSED_REMINDERS_LINK_TEXT = "See missed reminders";
export const REMINDERS_SAVED_TEXT = "Saved. New reminders follow these settings.";

interface ReminderSettingsCardProps {
  initial: ReminderSettings;
}

export function ReminderSettingsCard({ initial }: ReminderSettingsCardProps) {
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [first, setFirst] = useState(String(initial.windows[0] ?? 24));
  const [second, setSecond] = useState(initial.windows[1] === undefined ? "" : String(initial.windows[1]));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [status, setStatus] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setStatus(null);
    setFieldErrors({});
    startTransition(async () => {
      const res = await updateReminderSettings({
        reminders_enabled: enabled,
        first_window_h: first.trim() === "" ? Number.NaN : Number(first),
        second_window_h: second.trim() === "" ? null : Number(second),
      });
      if (res.success) {
        setFirst(String(res.settings.windows[0]));
        setSecond(res.settings.windows[1] === undefined ? "" : String(res.settings.windows[1]));
        setStatus({ type: "success", text: REMINDERS_SAVED_TEXT });
      } else {
        setFieldErrors(res.fieldErrors ?? {});
        setStatus({ type: "error", text: res.error || "Couldn't save the reminder settings. Try again." });
      }
    });
  };

  return (
    <Card data-reminder-settings="">
      <CardHeader>
        <div className="flex items-center gap-2">
          <BellRing aria-hidden="true" className="size-5 text-accent-fg" />
          <CardTitle className="text-title-3">Appointment reminders</CardTitle>
        </div>
        <CardDescription>
          WhatsApp reminders before each booked appointment, sent only to patients who agreed to them. A reminder that falls in the clinic&apos;s
          quiet hours waits until they end.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="flex flex-col gap-4">
          {initial.quota.reached && <Alert tone="warning">{QUOTA_REACHED_TEXT(initial.quota.limit)}</Alert>}
          {initial.quota.warning && <Alert tone="info">{QUOTA_WARNING_TEXT(initial.quota.sent, initial.quota.limit)}</Alert>}
          {status && <Alert tone={status.type === "success" ? "success" : "danger"}>{status.text}</Alert>}
          <Checkbox label="Send appointment reminders" checked={enabled} onCheckedChange={(next) => setEnabled(next === true)} />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              htmlFor="reminder-first-window"
              label="First reminder (hours before)"
              hint={`Between ${REMINDER_WINDOW_MIN_HOURS} and ${REMINDER_WINDOW_MAX_HOURS} hours.`}
              error={fieldErrors.first_window_h?.[0]}
            >
              <Input
                id="reminder-first-window"
                type="number"
                inputMode="numeric"
                min={REMINDER_WINDOW_MIN_HOURS}
                max={REMINDER_WINDOW_MAX_HOURS}
                step={1}
                value={first}
                onChange={(e) => setFirst(e.target.value)}
                disabled={!enabled}
              />
            </Field>
            <Field
              htmlFor="reminder-second-window"
              label="Second reminder (hours before, optional)"
              hint="Leave empty for one reminder."
              error={fieldErrors.second_window_h?.[0]}
            >
              <Input
                id="reminder-second-window"
                type="number"
                inputMode="numeric"
                min={REMINDER_WINDOW_MIN_HOURS}
                max={REMINDER_WINDOW_MAX_HOURS}
                step={1}
                value={second}
                onChange={(e) => setSecond(e.target.value)}
                disabled={!enabled}
              />
            </Field>
          </div>
          <p className="text-label text-fg-muted" data-reminder-usage="">
            {QUOTA_USAGE_TEXT(initial.quota.sent, initial.quota.limit, initial.quota.credits)}{" "}
            <Link href="/schedule/missed-reminders" className="font-medium text-accent-fg underline underline-offset-4">
              {MISSED_REMINDERS_LINK_TEXT}
            </Link>
          </p>
          <div>
            <Button type="submit" loading={isPending} startIcon={<Save />}>
              Save reminder settings
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
