"use client";

import { useCallback, useState } from "react";
import { Check } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { notify } from "@/components/ui/toast";
import { formatClinicTime } from "@/lib/datetime/format";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { cn } from "@/lib/utils";

/**
 * CLQ-15 (PO D1-D2, DESIGN_SYSTEM §6.8-6.9): the result of a long settings form, shown where the user is (next to its Save button), never at the
 * top of the form. A save shows a 4 s toast (role=status) and a persistent inline "Saved · 10:42 am" (role=status) left of the button until the
 * next edit; a failure shows a danger Alert (role=alert) directly above the button, kept until the next save. Focus stays on the button: no scroll,
 * no focus move; the live regions announce the result.
 */
export interface SaveConfirmationState {
  /** The clinic wall-clock time of the last save (`HH:mm`), or null. */
  savedAt: string | null;
  error: string | null;
  /** A save succeeded: the toast, then the inline status. */
  saved: (toast: string) => void;
  failed: (message: string) => void;
  /** An edit after a save: the inline status goes (the toast runs its 4 s). */
  edited: () => void;
  /** A new save starts: the previous result goes. */
  reset: () => void;
}

function clinicHhmm(timeZone: string, at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-IN", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const hour = parts.find((p) => p.type === "hour")?.value ?? "00";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
}

export function useSaveConfirmation(): SaveConfirmationState {
  const timeZone = useClinicTimeZone();
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saved = useCallback(
    (toast: string) => {
      setError(null);
      setSavedAt(clinicHhmm(timeZone));
      notify.success(toast);
    },
    [timeZone],
  );
  const failed = useCallback((message: string) => {
    setSavedAt(null);
    setError(message);
  }, []);
  const edited = useCallback(() => setSavedAt(null), []);
  const reset = useCallback(() => {
    setSavedAt(null);
    setError(null);
  }, []);
  return { savedAt, error, saved, failed, edited, reset };
}

/** The danger Alert directly above the Save row (role=alert), or nothing. */
export function SaveError({ state, className }: { state: SaveConfirmationState; className?: string }) {
  if (!state.error) return null;
  return (
    <Alert tone="danger" className={className}>
      {state.error}
    </Alert>
  );
}

/** The inline "Saved · 10:42 am" left of the Save button: a polite live region that always exists, so the result is announced once. */
export function SavedStatus({ state, className, testId }: { state: SaveConfirmationState; className?: string; testId?: string }) {
  return (
    <p role="status" aria-live="polite" data-testid={testId} className={cn("inline-flex min-h-6 items-center gap-1.5 text-label text-fg-muted", className)}>
      {state.savedAt && (
        <>
          <Check aria-hidden="true" strokeWidth={2.25} className="size-3.25 shrink-0 text-success-fg" />
          {`Saved · ${formatClinicTime(state.savedAt)}`}
        </>
      )}
    </p>
  );
}
