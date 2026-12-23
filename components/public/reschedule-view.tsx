"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Calendar, Clock, User } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { FOCUS_RING, TRANSITION } from "@/lib/ui/variants";
import { DEFAULT_CLINIC_TZ, nextNDays } from "@/lib/datetime";
import { ClinicHeader, DetailList, PublicCard, PublicPage, PublicStateCard, type PublicTone } from "./public-page";
import { formatDoctorName } from "@/lib/doctor-name";

/**
 * The reschedule page's client part (V2-11 11-05; rebuilt from the v1 page on the V2-06 parts, 320 px first). The route
 * (`/api/reschedule/<token>`) is unchanged: GET answers the clinic (name, phone), the doctor (name, specialty), the current time, the clinic's
 * zone and the free slots of a date; POST moves the visit (single use). Every refusal keeps the route's fixed text; the HTTP status names the
 * state (`data-public-state`): 404 not found, 410 used / revoked / expired, 400 closed, 409 not online (or the clinic unavailable), else error.
 */

interface AppointmentDetails {
  doctor_name: string;
  doctor_specialty: string;
  current_scheduled_at: string | null;
  clinic: { name: string; phone: string | null; address: string | null };
}

interface Refusal {
  state: string;
  tone: PublicTone;
  title: string;
  message: string;
}

/** The fixed text of SUB-02 (`CLINIC_UNAVAILABLE_MESSAGE`, server-only module): the 409 that carries it is the clinic-unavailable state. */
const CLINIC_UNAVAILABLE_TEXT = "This clinic's online services are unavailable.";

export function refusalOf(status: number, message: string): Refusal {
  if (status === 410) return { state: "gone", tone: "warning", title: "This link can no longer be used", message };
  if (status === 404) return { state: "not_found", tone: "danger", title: "Link not found", message };
  if (status === 409 && message === CLINIC_UNAVAILABLE_TEXT) return { state: "clinic_unavailable", tone: "neutral", title: message, message: "Please contact the clinic directly." };
  if (status === 409) return { state: "unavailable", tone: "neutral", title: "Can't reschedule online", message };
  if (status === 400) return { state: "closed", tone: "warning", title: "Can't reschedule", message };
  return { state: "error", tone: "danger", title: "Something went wrong", message };
}

type SlotsAnswer =
  | { ok: true; appointment: AppointmentDetails; slots: string[]; date: string; timeZone: string | null }
  | { ok: false; status: number; message: string };

/** One GET of the route: the appointment and a date's slots, or the refusal (status + the route's fixed text). */
async function readSlots(token: string, date?: string): Promise<SlotsAnswer> {
  try {
    const res = await fetch(`/api/reschedule/${token}${date ? `?date=${date}` : ""}`, { cache: "no-store" });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || data.success !== true) {
      return { ok: false, status: res.status, message: typeof data.error === "string" ? data.error : "Unable to load appointment details." };
    }
    return {
      ok: true,
      appointment: data.appointment as AppointmentDetails,
      slots: Array.isArray(data.available_slots) ? (data.available_slots as string[]) : [],
      date: String(data.selected_date ?? ""),
      timeZone: typeof data.timezone === "string" ? data.timezone : null,
    };
  } catch {
    return { ok: false, status: 0, message: "Failed to connect to the clinic server. Please try again." };
  }
}

const TILE = cn(
  "flex cursor-pointer flex-col items-center justify-center rounded-md border text-center disabled:cursor-not-allowed disabled:opacity-60",
  TRANSITION,
  FOCUS_RING,
);
const TILE_IDLE = "border-border-control bg-surface text-fg hover:bg-surface-muted";
const TILE_ON = "border-accent bg-accent text-fg-on-accent";

export function RescheduleView({ token }: { token: string }) {
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [appointment, setAppointment] = useState<AppointmentDetails | null>(null);
  const [availableSlots, setAvailableSlots] = useState<string[]>([]);
  const [selectedDate, setSelectedDate] = useState("");
  // The clinic's zone (V2-08 08-04a, R-16): the route sends it with the slots; dates and times are named in it.
  const [timeZone, setTimeZone] = useState<string>(DEFAULT_CLINIC_TZ);
  const [selectedSlot, setSelectedSlot] = useState<string | null>(null);
  const [confirmedNewTime, setConfirmedNewTime] = useState<string | null>(null);
  // Whether an appointment is on screen: a refusal before it is the page's state, after it an inline error (the shown appointment stays).
  const shown = useRef(false);

  // Applies one answer of the route (in a promise callback, never synchronously in an effect: react-hooks/set-state-in-effect).
  const apply = useCallback((answer: SlotsAnswer) => {
    if (answer.ok) {
      shown.current = true;
      setAppointment(answer.appointment);
      setAvailableSlots(answer.slots);
      setSelectedDate(answer.date);
      if (answer.timeZone) setTimeZone(answer.timeZone);
    } else if (shown.current) {
      setError(answer.message);
    } else {
      setRefusal(refusalOf(answer.status, answer.message));
    }
    setLoading(false);
  }, []);

  const loadSlots = (date?: string) => void readSlots(token, date).then(apply);

  useEffect(() => {
    let live = true;
    void readSlots(token).then((answer) => {
      if (live) apply(answer);
    });
    return () => {
      live = false;
    };
  }, [token, apply]);

  const chooseDate = (date: string) => {
    setSelectedSlot(null);
    setSelectedDate(date);
    setLoading(true);
    setError(null);
    loadSlots(date);
  };

  const confirmReschedule = async () => {
    if (!selectedSlot) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/reschedule/${token}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newScheduledAt: selectedSlot }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data.success !== true) {
        setError(typeof data.error === "string" ? data.error : "Failed to confirm reschedule.");
        return;
      }
      setConfirmedNewTime(typeof data.new_scheduled_at === "string" ? data.new_scheduled_at : selectedSlot);
    } catch {
      setError("An unexpected network error occurred. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  // The next 5 clinic dates (V2-03 03-05) in the clinic's zone; each label formats noon UTC of that calendar date in UTC, so it names the
  // same date in any browser.
  const dateOptions = nextNDays(timeZone, 5).map((isoDate) => {
    const d = new Date(`${isoDate}T12:00:00Z`);
    return {
      isoDate,
      day: d.toLocaleDateString("en-IN", { weekday: "short", timeZone: "UTC" }),
      date: d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }),
    };
  });
  const formatSlotTime = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone });
  const formatDateTime = (iso: string) => new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short", timeZone });

  if (refusal) {
    return (
      <PublicPage>
        <PublicStateCard
          state={refusal.state}
          tone={refusal.tone}
          title={refusal.title}
          action={
            refusal.state === "error" ? (
              <Button type="button" variant="secondary" size="lg" className="w-full" onClick={() => {
                  setRefusal(null);
                  setLoading(true);
                  loadSlots();
                }}>
                Try again
              </Button>
            ) : undefined
          }
        >
          {refusal.message}
        </PublicStateCard>
      </PublicPage>
    );
  }

  if (!appointment) {
    return (
      <PublicPage>
        <PublicCard role="status" aria-live="polite" className="flex flex-col gap-3" data-public-state="loading">
          <span className="sr-only">Loading appointment options…</span>
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-24 w-full" />
        </PublicCard>
      </PublicPage>
    );
  }

  if (confirmedNewTime) {
    return (
      <PublicPage>
        <PublicStateCard state="done" tone="success" title="Appointment rescheduled" phone={appointment.clinic.phone}>
          <div className="flex flex-col gap-3 text-left">
            <p className="text-center">We have updated your consultation time.</p>
            <DetailList
              items={[
                { label: "Doctor", value: formatDoctorName(appointment.doctor_name) },
                { label: "New time", value: formatDateTime(confirmedNewTime), testId: "new-time" },
                { label: "Clinic", value: appointment.clinic.name },
              ]}
            />
            <p className="text-center">A confirmation message has been queued to your WhatsApp number.</p>
          </div>
        </PublicStateCard>
      </PublicPage>
    );
  }

  return (
    <PublicPage>
      <ClinicHeader name={appointment.clinic.name} phone={appointment.clinic.phone}>
        <p className="mt-1 flex items-center gap-1.5 text-body-sm text-fg-secondary">
          <User aria-hidden="true" className="size-4 shrink-0 text-fg-icon" />
          <span className="min-w-0 break-words">
            {formatDoctorName(appointment.doctor_name)} ({appointment.doctor_specialty})
          </span>
        </p>
      </ClinicHeader>

      {appointment.current_scheduled_at && (
        <PublicCard className="flex flex-wrap items-center justify-between gap-2 text-body-sm" data-public-state="ok">
          <span className="inline-flex items-center gap-2 text-fg-secondary">
            <Clock aria-hidden="true" className="size-4 text-fg-icon" />
            Current time
          </span>
          <span className="font-semibold text-fg" data-current-time="">
            {formatDateTime(appointment.current_scheduled_at)}
          </span>
        </PublicCard>
      )}

      <PublicCard className="flex flex-col gap-3" aria-labelledby="reschedule-date">
        <h2 id="reschedule-date" className="flex items-center gap-2 text-title-3 text-fg">
          <Calendar aria-hidden="true" className="size-4 text-accent" />
          1. Choose a date
        </h2>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
          {dateOptions.map((opt) => {
            const on = selectedDate === opt.isoDate;
            return (
              <button
                key={opt.isoDate}
                type="button"
                aria-pressed={on}
                disabled={loading}
                onClick={() => chooseDate(opt.isoDate)}
                className={cn(TILE, "min-h-14 px-1 py-2", on ? TILE_ON : TILE_IDLE)}
              >
                <span className="text-caption font-semibold uppercase">{opt.day}</span>
                <span className="text-label font-semibold">{opt.date}</span>
              </button>
            );
          })}
        </div>
      </PublicCard>

      <PublicCard className="flex flex-col gap-3" aria-labelledby="reschedule-time" aria-busy={loading || undefined}>
        <h2 id="reschedule-time" className="flex items-center gap-2 text-title-3 text-fg">
          <Clock aria-hidden="true" className="size-4 text-accent" />
          2. Choose a time
        </h2>
        {loading ? (
          <Skeleton className="h-24 w-full" />
        ) : availableSlots.length === 0 ? (
          <p className="rounded-md border border-dashed border-border p-4 text-center text-body-sm text-fg-muted" data-no-slots="">
            No available slots for this date. Please pick another day or call the clinic.
          </p>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            {availableSlots.map((slot) => {
              const on = selectedSlot === slot;
              return (
                <button
                  key={slot}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setSelectedSlot(slot)}
                  className={cn(TILE, "min-h-11 px-1 text-label font-semibold", on ? TILE_ON : TILE_IDLE)}
                >
                  {formatSlotTime(slot)}
                </button>
              );
            })}
          </div>
        )}
      </PublicCard>

      {error && <Alert tone="danger">{error}</Alert>}

      <Button
        type="button"
        variant="primary"
        size="lg"
        className="w-full"
        disabled={!selectedSlot}
        loading={submitting}
        onClick={() => void confirmReschedule()}
        endIcon={<ArrowRight aria-hidden="true" />}
      >
        Confirm new time
      </Button>
    </PublicPage>
  );
}
