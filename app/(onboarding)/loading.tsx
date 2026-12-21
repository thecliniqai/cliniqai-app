/**
 * Onboarding route loading state (V2-06 06-04a; CLQ-13 F6): the onboarding shell's frame (brand, the rail from 720 px, CLQ-22 D1) with a
 * static `sunken` skeleton (no shimmer, DESIGN_SYSTEM §4.5). No step number is guessed: the progress slot is a skeleton line.
 */
import { BrandMark } from "@/components/brand/brand-mark";
import { PRODUCT_NAME } from "@/lib/design/brand";

export default function OnboardingLoading() {
  return (
    <div className="flex min-h-app flex-col bg-canvas min-[45rem]:flex-row" aria-busy="true" data-testid="onboarding-loading">
      <div className="border-b border-border bg-surface min-[45rem]:w-70 min-[45rem]:shrink-0 min-[45rem]:border-b-0 min-[45rem]:border-r min-[45rem]:bg-surface-soft min-[45rem]:px-6 min-[45rem]:pt-7 lg:w-82 lg:px-7">
        <p className="flex h-bar items-center gap-2 pl-4 font-display text-title-2 tracking-title text-fg min-[45rem]:h-auto min-[45rem]:pl-0">
          <BrandMark size={28} decorative />
          <span className="font-extrabold">{PRODUCT_NAME}</span>
        </p>
        <div className="px-4 pb-3.5 pt-1 min-[45rem]:px-0 min-[45rem]:pt-10">
          <div className="h-4 w-32 rounded-md bg-sunken" />
          <div className="mt-2 h-1 rounded-pill bg-sunken min-[45rem]:hidden" />
          <div className="mt-4 hidden gap-5 min-[45rem]:grid">
            <div className="h-6 w-40 rounded-md bg-sunken" />
            <div className="h-6 w-44 rounded-md bg-sunken" />
            <div className="h-6 w-36 rounded-md bg-sunken" />
            <div className="h-6 w-28 rounded-md bg-sunken" />
          </div>
        </div>
      </div>
      <main className="min-w-0 flex-1 px-4 pb-8 pt-6 min-[45rem]:px-10 min-[45rem]:pt-14 lg:px-16 lg:pt-18">
        <div className="mx-auto max-w-130 min-[45rem]:mx-0">
          <span className="sr-only">Loading…</span>
          <div className="h-5.5 w-28 rounded-pill bg-sunken" />
          <div className="mt-3.5 h-7 w-2/3 rounded-md bg-sunken" />
          <div className="mt-3 h-4 w-full rounded-md bg-sunken" />
          <div className="mt-1.5 h-4 w-4/5 rounded-md bg-sunken" />
          <div className="mt-7 h-11 rounded-md bg-sunken" />
          <div className="mt-4 h-11 rounded-md bg-sunken" />
        </div>
      </main>
    </div>
  );
}
