import { cn } from "@/lib/utils";
import { en } from "@/messages/en";
import { fill, istDate, istDayMonth } from "./steps";

/**
 * CLQ-13 step 3 timeline (plan §2.1): information, not decoration. Today (AutoPay set up, ₹5 verified and refunded) → the free
 * trial → the first payment date and amount. Vertical on phones, three columns from `lg`. Dates in IST from the server's values.
 */
export function TrialTimeline(props: { todayIso: string; firstChargeIso: string; charge: string }) {
  const t = en.onboarding.plan;
  const tl = t.timeline;
  const today = istDate(props.todayIso);
  const date = istDate(props.firstChargeIso);
  const points = [
    { when: fill(tl.today_when, { today }), what: tl.today_what, why: tl.today_why, now: true },
    {
      when: fill(tl.trial_when, { today: istDayMonth(props.todayIso), date: istDayMonth(props.firstChargeIso) }),
      what: tl.trial_what,
      why: tl.trial_why,
      now: false,
    },
    { when: fill(tl.first_when, { date }), what: tl.first_what, why: fill(tl.first_why, { charge: props.charge }), now: false },
  ];
  return (
    <ol aria-label={t.timeline_label} className="lg:grid lg:grid-cols-3 lg:gap-4" data-testid="trial-timeline">
      {points.map((p, i) => (
        <li key={p.what} className="relative pb-4 pl-7 last:pb-0 lg:pb-0 lg:pl-0 lg:pt-5.5">
          <span
            aria-hidden="true"
            className={cn("absolute left-1 top-1.25 size-2.25 rounded-pill border-2 border-accent lg:left-0 lg:top-0", p.now ? "bg-accent" : "bg-surface")}
          />
          {i < points.length - 1 ? (
            <span
              aria-hidden="true"
              className="absolute bottom-0 left-2 top-4.5 w-px bg-border-strong lg:-right-3 lg:bottom-auto lg:left-4 lg:top-1 lg:h-px lg:w-auto"
            />
          ) : null}
          <p className="text-label font-medium text-fg-muted tabular-nums">{p.when}</p>
          <p className="mt-px text-body font-semibold leading-5 text-fg">{p.what}</p>
          <p className="mt-0.5 text-body-sm text-fg-secondary tabular-nums">{p.why}</p>
        </li>
      ))}
    </ol>
  );
}
