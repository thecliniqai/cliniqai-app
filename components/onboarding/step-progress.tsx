import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";
import { fill, ONBOARDING_STEPS, type OnboardingStep } from "./steps";

/**
 * CLQ-13 progress (plan §2.4): one `<nav>` with a visible "Step n of 4" line and one `<ol>` of the four steps. Phones show four
 * 4 px segments backed by the visible "Step n of 4 · label" text; from `lg` the rail shows the numbered list. Exactly one
 * `aria-current="step"` (none when `current` is "complete"). Steps are not links: nothing to tab through. State never by colour
 * alone: a completed step has a tick and the "Completed:" text, the current one a number, a bold label and `aria-current`.
 */
export function StepProgress({ current }: { current: OnboardingStep | "complete" }) {
  const t = en.onboarding;
  const at = current === "complete" ? 5 : current;
  const currentLabel = current === "complete" ? null : ONBOARDING_STEPS[current - 1].label;
  return (
    <nav aria-label={t.progress_label} className="w-full px-4 pb-3.5 pt-1 lg:px-0 lg:pb-0 lg:pt-10" data-testid="onboarding-progress">
      <p className="mb-2 text-body-sm text-fg-secondary lg:mb-4 lg:text-label lg:font-medium lg:text-fg-muted">
        <span className="font-semibold text-fg lg:font-medium lg:text-fg-muted">
          {current === "complete" ? t.complete : fill(t.step_count, { n: current })}
        </span>
        <span className="lg:hidden">{current === "complete" ? ` · ${t.complete_count}` : ` · ${currentLabel}`}</span>
      </p>
      <ol className="grid grid-cols-4 gap-1.5 lg:block">
        {ONBOARDING_STEPS.map(({ step, label, sub }) => {
          const done = step < at;
          const isCurrent = step === at;
          return (
            <li
              key={step}
              aria-current={isCurrent ? "step" : undefined}
              data-state={done ? "done" : isCurrent ? "current" : "todo"}
              className={cn(
                "relative h-1 rounded-pill lg:flex lg:h-auto lg:items-start lg:gap-3 lg:rounded-none lg:bg-transparent lg:pb-5.5 lg:last:pb-0",
                done || isCurrent ? "bg-accent" : "bg-border",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "sr-only lg:not-sr-only lg:z-10 lg:grid lg:size-6 lg:shrink-0 lg:place-items-center lg:rounded-pill lg:border-[1.5px] lg:text-label lg:font-semibold lg:tabular-nums",
                  done
                    ? "lg:border-accent lg:bg-accent lg:text-fg-on-accent"
                    : isCurrent
                      ? "lg:border-accent lg:bg-surface lg:text-accent lg:ring-3 lg:ring-accent-subtle"
                      : "lg:border-border-control lg:bg-surface lg:text-fg-muted",
                )}
              >
                {done ? <Check className="size-3.5" strokeWidth={2.4} /> : step}
              </span>
              <span
                className={cn(
                  "sr-only lg:not-sr-only lg:pt-0.5 lg:text-body lg:leading-5",
                  done ? "lg:text-fg-secondary" : isCurrent ? "lg:font-semibold lg:text-fg" : "lg:text-fg-muted",
                )}
              >
                {done ? <span className="sr-only">{t.completed_prefix}</span> : null}
                {label}
                <span className="block text-label font-normal text-fg-muted lg:mt-0.5">{sub}</span>
              </span>
              {step < 4 ? (
                <span
                  aria-hidden="true"
                  className={cn("absolute bottom-0.5 left-2.75 top-7 hidden w-px lg:block", done ? "bg-accent" : "bg-border-strong")}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
