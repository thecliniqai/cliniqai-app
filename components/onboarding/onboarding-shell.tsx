import type { ReactNode, Ref } from "react";
import { BrandMark } from "@/components/brand/brand-mark";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";
import { OnboardingSignOut } from "./onboarding-sign-out";
import { StepProgress } from "./step-progress";
import type { OnboardingStep } from "./steps";

/**
 * CLQ-13 onboarding shell (plan §2.1, PO D1): one frame for `/clinic/new` and `/onboarding/billing`. Phones: a 52 px top bar (mark,
 * product name, Sign out) and the compact progress line. From `lg`: a 328 px rail on `surface-soft` with the numbered steps, a
 * short "what you need / why we ask" note and the signed-in email; the content sits in a 520 px column on white. Hairlines only
 * ("Paper, not dashboard"). One `<h1 tabIndex={-1}>` per view (the step title; `useStepFocus` moves focus to it on a client step
 * change). `step={null}` (refusals, members who are not the owner) renders no progress. "Sign out" renders once and moves.
 *
 * Presentational, no client state: usable from the server pages and from the client billing component. `enter` (PO D3, E1)
 * plays the 200 ms fade + 4 px rise on the content, only under `motion-safe`.
 */
export function OnboardingShell({
  step,
  title,
  lead,
  leadTestId,
  eyebrow,
  aside,
  signedInAs,
  testId,
  headingRef,
  enter = false,
  contentKey,
  rootData,
  children,
}: {
  step: OnboardingStep | "complete" | null;
  title: string;
  lead?: ReactNode;
  leadTestId?: string;
  eyebrow?: ReactNode;
  aside?: { title: string; items: readonly string[] } | null;
  signedInAs?: string | null;
  testId: string;
  headingRef?: Ref<HTMLHeadingElement>;
  enter?: boolean;
  /** Remounts the content (and replays `enter`) when the step changes. */
  contentKey?: string | number;
  /** Extra `data-*` markers on the root (kept test hooks such as `data-clinic-new-refused`). */
  rootData?: Record<`data-${string}`, string>;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-app flex-col bg-canvas lg:flex-row" data-testid={testId} data-onboarding-step={step ?? "none"} {...rootData}>
      <header className="flex flex-wrap items-center border-b border-border bg-surface lg:w-82 lg:shrink-0 lg:flex-col lg:flex-nowrap lg:items-stretch lg:border-b-0 lg:border-r lg:bg-surface-soft lg:px-7 lg:pb-6 lg:pt-7">
        <p className="flex h-bar min-w-0 flex-1 items-center gap-2 pl-4 font-display text-title-2 tracking-title text-fg lg:h-auto lg:flex-none lg:pl-0">
          <BrandMark size={28} decorative />
          <span className="font-extrabold">{PRODUCT_NAME}</span>
        </p>
        <OnboardingSignOut className="pr-3 lg:order-11 lg:pr-0" />
        {step !== null ? <StepProgress current={step} /> : null}
        {aside ? (
          <div className="mt-9 hidden border-t border-border pt-5 text-body-sm text-fg-secondary lg:block">
            <p className="mb-1.5 text-body-sm font-semibold text-fg">{aside.title}</p>
            <ul className="grid gap-0">
              {aside.items.map((item) => (
                <li key={item} className="relative py-0.75 pl-4 before:absolute before:left-0.5 before:top-2.75 before:h-px before:w-1.25 before:bg-border-control">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {signedInAs ? (
          <p className="hidden pt-5 text-label text-fg-muted lg:order-10 lg:mt-auto lg:block">
            {en.onboarding.signed_in_as} <span className="break-all">{signedInAs}</span>
          </p>
        ) : null}
      </header>
      <main className="flex-1 px-4 pb-8 pt-6 lg:px-16 lg:pb-12 lg:pt-18">
        <div key={contentKey} className={cn("mx-auto max-w-130 lg:mx-0", enter && "motion-safe:step-enter")} data-step-body="">
          {eyebrow}
          <h1 id="onboarding-step-title" ref={headingRef} tabIndex={-1} className="font-display text-title-1 tracking-title text-fg lg:text-display">
            {title}
          </h1>
          {lead ? (
            <p className="mt-2 max-w-prose text-body-lg text-fg-secondary" data-testid={leadTestId}>
              {lead}
            </p>
          ) : null}
          {children}
        </div>
      </main>
    </div>
  );
}

/** The step-1 "Email verified" chip (success tone, text + tick: never colour alone). */
export function VerifiedChip({ children }: { children: ReactNode }) {
  return (
    <p className="mb-3 inline-flex items-center gap-1.5 rounded-pill bg-success-bg py-0.75 pl-2 pr-2.5 text-label font-semibold text-success-fg">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
      {children}
    </p>
  );
}
