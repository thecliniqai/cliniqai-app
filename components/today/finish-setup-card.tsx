"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { Check, ChevronRight } from "lucide-react";
import { readDevicePref, writeDevicePref } from "@/lib/pwa/device-prefs";
import { fill } from "@/components/onboarding/steps";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";
import type { SetupChecklist } from "@/features/onboarding/queries";
import { isHiddenFor, withHidden } from "./finish-setup-pref";

/**
 * CLQ-13 B1 (plan §2.6, PO D8): the Today "Finish setting up {clinic}" list for owner and admin, rendered by the Today page from
 * `readSetupChecklist()` (data, never a guess). Rows link to the existing Settings pages, which keep their own permission and
 * recent-sign-in checks. It disappears when every item is done; "Hide" is a device preference (like the install card: read after
 * hydration, so the server render and hydration show nothing), kept per clinic: hiding one clinic's list does not hide another's on the
 * same device. Hairline card, no shadow.
 */
const HIDDEN_KEY = "clinicos.pref.finishSetupHidden" as const;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === HIDDEN_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function useHidden(tenantId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isHiddenFor(readDevicePref(HIDDEN_KEY), tenantId),
    () => true,
  );
}

export function FinishSetupCard({ checklist, tenantId }: { checklist: SetupChecklist; tenantId: string }) {
  const hidden = useHidden(tenantId);
  const t = en.onboarding.finish_setup;
  const total = checklist.items.length;
  const done = checklist.items.filter((i) => i.done).length;
  if (hidden || done === total) return null;

  const label = (key: SetupChecklist["items"][number]["key"]) =>
    key === "plan" ? (checklist.trialing ? t.items.plan_trial : t.items.plan_active) : t.items[key];

  return (
    <section
      aria-labelledby="finish-setup-title"
      className="rounded-lg border border-border bg-surface lg:max-w-160"
      data-finish-setup=""
      data-testid="finish-setup"
    >
      <div className="flex items-start justify-between gap-3 px-4 pb-2.5 pt-3.5">
        <div className="min-w-0">
          <h2 id="finish-setup-title" className="font-display text-title-2 text-fg wrap-anywhere">
            {checklist.clinicName ? fill(t.title, { clinic: checklist.clinicName }) : t.title_fallback}
          </h2>
          <p className="mt-0.5 text-body-sm text-fg-secondary tabular-nums" data-testid="finish-setup-progress">
            {fill(t.progress, { done, total })}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            writeDevicePref(HIDDEN_KEY, withHidden(readDevicePref(HIDDEN_KEY), tenantId));
            listeners.forEach((l) => l());
          }}
          className="inline-flex min-h-control min-w-control shrink-0 items-center justify-center rounded-sm px-1 text-body-sm font-medium text-fg-secondary hover:text-fg hover:underline focus-visible:focus-ring"
          data-testid="finish-setup-hide"
        >
          {t.hide}
        </button>
      </div>
      <div className="mx-4 mb-1.5 h-1 overflow-hidden rounded-pill bg-border" aria-hidden="true">
        <div className="h-full rounded-pill bg-accent" style={{ width: `${Math.round((done / total) * 100)}%` }} />
      </div>
      <ul>
        {checklist.items.map((item) => {
          const copy = label(item.key);
          const ring = (
            <span
              aria-hidden="true"
              className={cn(
                "grid size-5.5 shrink-0 place-items-center rounded-pill border-[1.5px]",
                item.done ? "border-success-solid bg-success-solid text-fg-on-accent" : "border-border-control",
              )}
            >
              {item.done ? <Check className="size-3.5" strokeWidth={2.4} /> : null}
            </span>
          );
          const text = (
            <span className="min-w-0 flex-1">
              <span className={cn("block text-body leading-5", item.done ? "font-medium text-fg-secondary" : "font-semibold text-fg")}>
                {item.done ? <span className="sr-only">{t.done_prefix}</span> : null}
                {copy.label}
              </span>
              <span className="text-body-sm text-fg-muted">{copy.hint}</span>
            </span>
          );
          return (
            <li key={item.key} className="border-t border-border" data-setup-item={item.key} data-done={item.done ? "true" : "false"}>
              {item.done || !item.href ? (
                <div className="flex min-h-14 items-center gap-3 px-4 py-2">
                  {ring}
                  {text}
                </div>
              ) : (
                <Link href={item.href} className="flex min-h-14 items-center gap-3 px-4 py-2 hover:bg-surface-soft focus-visible:focus-ring-inset">
                  {ring}
                  {text}
                  <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-fg-icon" />
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
