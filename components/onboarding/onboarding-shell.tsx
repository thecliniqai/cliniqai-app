import type { ReactNode, Ref } from "react";
import { BrandMark } from "@/components/brand/brand-mark";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";
import { OnboardingSignOut } from "./onboarding-sign-out";
import { StepProgress, type StepPreview } from "./step-progress";
import type { OnboardingStep } from "./steps";

/**
 * CLQ-13 onboarding shell (plan §2.1, PO D1): one frame for `/clinic/new` and `/onboarding/billing`. Phones: a 52 px top bar (mark,
 * product name, Sign out) and the compact progress line. From 720 px (CLQ-22 D1; 280 px, 328 px from `lg`): a rail on
 * `surface-soft` with the numbered steps, a short "what you need / why we ask" note and the signed-in email; the content sits in a
 * 520 px column on white. Hairlines only
 * ("Paper, not dashboard"). One `<h1 tabIndex={-1}>` per view (the step title; `useStepFocus` moves focus to it on a client step
 * change). `step={null}` (refusals, members who are not the owner) renders no progress. "Sign out" renders once and moves.
 *
 * Presentational, no client state: usable from the server pages and from the client billing component. `enter` (PO D3, E1)
 * plays the 200 ms fade + 4 px rise on the content, only under `motion-safe`.
 *
 * CLQ-22 (signup, before any session): `step="preview"` lists the four steps to come with none current, `showSignOut={false}` drops
 * Sign out, `phoneNote` is the one line under the phone top bar, and `railFoot` takes the rail foot slot of `signedInAs`.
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
  showSignOut = true,
  phoneNote,
  railFoot,
  stepPreviewLabel,
  children,
}: {
  step: OnboardingStep | "complete" | StepPreview | null;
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
  /** Renders the one "Sign out" (false on signup: no session yet). */
  showSignOut?: boolean;
  /** Phones only: one line under the top bar (hidden from 720 px). */
  phoneNote?: ReactNode;
  /** Rail only: the foot line (when there is no `signedInAs`). */
  railFoot?: ReactNode;
  /** `step="preview"` only: the label over the list of steps to come. */
  stepPreviewLabel?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-h-app flex-col bg-canvas min-[45rem]:flex-row" data-testid={testId} data-onboarding-step={step ?? "none"} {...rootData}>
      <header className="flex flex-wrap items-center border-b border-border bg-surface min-[45rem]:w-70 min-[45rem]:shrink-0 min-[45rem]:flex-col min-[45rem]:flex-nowrap min-[45rem]:items-stretch min-[45rem]:border-b-0 min-[45rem]:border-r min-[45rem]:bg-surface-soft min-[45rem]:px-6 min-[45rem]:pb-6 min-[45rem]:pt-7 lg:w-82 lg:px-7">
        <p className="flex h-bar min-w-0 flex-1 items-center gap-2 pl-4 font-display text-title-2 tracking-title text-fg min-[45rem]:h-auto min-[45rem]:flex-none min-[45rem]:pl-0">
          <BrandMark size={28} decorative />
          <span className="font-extrabold">{PRODUCT_NAME}</span>
        </p>
        {showSignOut ? <OnboardingSignOut className="pr-3 min-[45rem]:order-11 min-[45rem]:pr-0" /> : null}
        {phoneNote ? (
          <p className="w-full px-4 pb-3 text-body-sm text-fg-secondary min-[45rem]:hidden" data-testid="shell-phone-note">
            {phoneNote}
          </p>
        ) : null}
        {step !== null ? <StepProgress current={step} previewLabel={stepPreviewLabel} /> : null}
        {aside ? (
          <div className="mt-9 hidden border-t border-border pt-5 text-body-sm text-fg-secondary min-[45rem]:block">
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
          <p className="hidden pt-5 text-label text-fg-muted min-[45rem]:order-10 min-[45rem]:mt-auto min-[45rem]:block">
            {en.onboarding.signed_in_as} <span className="break-all">{signedInAs}</span>
          </p>
        ) : railFoot ? (
          <p className="hidden pt-5 text-label text-fg-muted min-[45rem]:order-10 min-[45rem]:mt-auto min-[45rem]:block">{railFoot}</p>
        ) : null}
      </header>
      <main className="min-w-0 flex-1 px-4 pb-8 pt-6 min-[45rem]:px-10 min-[45rem]:pt-14 lg:px-16 lg:pb-12 lg:pt-18">
        <div key={contentKey} className={cn("mx-auto max-w-130 min-[45rem]:mx-0", enter && "motion-safe:step-enter")} data-step-body="">
          {eyebrow}
          <h1 id="onboarding-step-title" ref={headingRef} tabIndex={-1} className="font-display text-title-1 tracking-title text-fg min-[45rem]:text-display">
            {title}
          </h1>
          {lead ? (
            <p className="mt-2 max-w-prose text-body-lg text-fg-secondary wrap-anywhere" data-testid={leadTestId}>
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
