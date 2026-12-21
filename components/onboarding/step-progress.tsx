import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";
import { fill, ONBOARDING_STEPS, type OnboardingStep } from "./steps";

/** The steps before signup is done (CLQ-22): all four to do, no current step; rail only (phones get one line instead). */
export type StepPreview = "preview";

/**
 * CLQ-13 progress (plan §2.4): one `<nav>` with a visible "Step n of 4" line and one `<ol>` of the four steps. Phones show four
 * 4 px segments backed by the visible "Step n of 4 · label" text; from 720 px (CLQ-22 D1) the rail shows the numbered list.
 * Exactly one `aria-current="step"` (none when `current` is "complete" or "preview"). Steps are not links: nothing to tab through.
 * State never by colour alone: a completed step has a tick and the "Completed:" text, the current one a number, a bold label and
 * `aria-current`. "preview" (signup, CLQ-22): the same rail list under "After you create your account", hidden on phones.
 */
export function StepProgress({ current, previewLabel }: { current: OnboardingStep | "complete" | StepPreview; previewLabel?: string }) {
  const t = en.onboarding;
  const preview = current === "preview";
  const at = current === "complete" ? 5 : preview ? 0 : current;
  const currentLabel = current === "complete" || preview ? null : ONBOARDING_STEPS[current - 1].label;
  return (
    <nav
      aria-label={preview ? undefined : t.progress_label}
      aria-labelledby={preview ? "signup-steps-preview-label" : undefined}
      className={cn(
        "w-full px-4 pb-3.5 pt-1 min-[45rem]:block min-[45rem]:px-0 min-[45rem]:pb-0 min-[45rem]:pt-10",
        preview && "hidden",
      )}
      data-testid={preview ? "signup-steps-preview" : "onboarding-progress"}
    >
      <p id={preview ? "signup-steps-preview-label" : undefined} className="mb-2 text-body-sm text-fg-secondary min-[45rem]:mb-4 min-[45rem]:text-label min-[45rem]:font-medium min-[45rem]:text-fg-muted">
        <span className="font-semibold text-fg min-[45rem]:font-medium min-[45rem]:text-fg-muted">
          {preview ? previewLabel : current === "complete" ? t.complete : fill(t.step_count, { n: current })}
        </span>
        {preview ? null : (
          <span className="min-[45rem]:hidden">{current === "complete" ? ` · ${t.complete_count}` : ` · ${currentLabel}`}</span>
        )}
      </p>
      <ol className="grid grid-cols-4 gap-1.5 min-[45rem]:block">
        {ONBOARDING_STEPS.map(({ step, label, sub }) => {
          const done = step < at;
          const isCurrent = step === at;
          return (
            <li
              key={step}
              aria-current={isCurrent ? "step" : undefined}
              data-state={done ? "done" : isCurrent ? "current" : "todo"}
              className={cn(
                "relative h-1 rounded-pill min-[45rem]:flex min-[45rem]:h-auto min-[45rem]:items-start min-[45rem]:gap-3 min-[45rem]:rounded-none min-[45rem]:bg-transparent min-[45rem]:pb-5.5 min-[45rem]:last:pb-0",
                done || isCurrent ? "bg-accent" : "bg-border",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "sr-only min-[45rem]:not-sr-only min-[45rem]:z-10 min-[45rem]:grid min-[45rem]:size-6 min-[45rem]:shrink-0 min-[45rem]:place-items-center min-[45rem]:rounded-pill min-[45rem]:border-[1.5px] min-[45rem]:text-label min-[45rem]:font-semibold min-[45rem]:tabular-nums",
                  done
                    ? "min-[45rem]:border-accent min-[45rem]:bg-accent min-[45rem]:text-fg-on-accent"
                    : isCurrent
                      ? "min-[45rem]:border-accent min-[45rem]:bg-surface min-[45rem]:text-accent min-[45rem]:ring-3 min-[45rem]:ring-accent-subtle"
                      : "min-[45rem]:border-border-control min-[45rem]:bg-surface min-[45rem]:text-fg-muted",
                )}
              >
                {done ? <Check className="size-3.5" strokeWidth={2.4} /> : step}
              </span>
              <span
                className={cn(
                  "sr-only min-[45rem]:not-sr-only min-[45rem]:pt-0.5 min-[45rem]:text-body min-[45rem]:leading-5",
                  done ? "min-[45rem]:text-fg-secondary" : isCurrent ? "min-[45rem]:font-semibold min-[45rem]:text-fg" : "min-[45rem]:text-fg-muted",
                )}
              >
                {done ? <span className="sr-only">{t.completed_prefix}</span> : null}
                {label}
                <span className="block text-label font-normal text-fg-muted min-[45rem]:mt-0.5">{sub}</span>
              </span>
              {step < 4 ? (
                <span
                  aria-hidden="true"
                  className={cn("absolute bottom-0.5 left-2.75 top-7 hidden w-px min-[45rem]:block", done ? "bg-accent" : "bg-border-strong")}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
