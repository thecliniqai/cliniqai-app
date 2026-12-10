import { Check, Clock } from "lucide-react";
import { formatINR } from "@/lib/money/format";
import { en } from "@/messages/en";
import { fill, istDate } from "./steps";

/** The AutoPay verification amount (SUB §5.1: ₹5, refunded). */
const VERIFICATION_PAISE = 500;

/**
 * CLQ-13 step 3 plan slip (PO D2: one Standard plan, a summary, no picker): what the plan is, then when and how much (`<dl>`).
 * Every amount comes from the server's price (`basePaise`, `chargePaise`) through `formatINR`; the browser computes no price. Price
 * labels read "₹1,499 + GST", totals "incl. 18% GST" (DESIGN_SYSTEM §4.6). Hairline border, no shadow.
 */
export function PlanSummary(props: { basePaise: number | null; chargePaise: number | null; trialEligible: boolean; firstChargeIso: string }) {
  const t = en.onboarding.plan;
  const charge = props.chargePaise !== null ? formatINR(props.chargePaise) : null;
  return (
    <section aria-labelledby="plan-summary-name" className="rounded-lg border border-border-strong bg-surface" data-testid="plan-summary">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1 px-4 pb-3.5 pt-4">
        <div>
          <h2 id="plan-summary-name" className="font-display text-title-2 text-fg">
            {t.plan_name}
          </h2>
          <p className="mt-0.5 text-label text-fg-muted">{t.plan_tagline}</p>
        </div>
        {props.basePaise !== null ? (
          <div className="lg:text-right">
            <p className="font-display text-title-1 tracking-title text-fg tabular-nums">
              {formatINR(props.basePaise)} <span className="font-sans text-body-sm font-medium tracking-normal text-fg-secondary">{t.price_unit}</span>
            </p>
            {charge ? <p className="text-label text-fg-muted tabular-nums">{fill(t.price_total, { charge })}</p> : null}
          </div>
        ) : null}
      </div>
      <ul aria-label={t.included_label} className="grid gap-x-4 gap-y-1.5 border-t border-border px-4 py-3 text-body-sm text-fg-secondary lg:grid-cols-2">
        {t.included.map((item) => (
          <li key={item} className="flex items-start gap-2">
            <Check aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-success-fg" strokeWidth={2.4} />
            {item}
          </li>
        ))}
        <li className="flex items-start gap-2 text-fg-muted">
          <Clock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.9} />
          {t.ai_soon}
        </li>
      </ul>
      {charge ? (
        <dl className="border-t border-border px-4 py-1 text-body-sm">
          {props.trialEligible ? (
            <>
              <Row term={t.due_today} note={t.due_today_trial_note} value={formatINR(VERIFICATION_PAISE)} />
              <Row term={fill(t.first_payment, { date: istDate(props.firstChargeIso) })} note={t.first_payment_note} value={charge} strong />
            </>
          ) : (
            <Row term={t.due_today} note={t.due_today_plan_note} value={charge} strong />
          )}
        </dl>
      ) : null}
    </section>
  );
}

function Row({ term, note, value, strong = false }: { term: string; note: string; value: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-4 border-b border-border py-2.25 last:border-b-0">
      <dt className={strong ? "text-fg" : "text-fg-secondary"}>
        {term}
        <span className="block text-label text-fg-muted">{note}</span>
      </dt>
      <dd className="whitespace-nowrap text-right font-semibold text-fg tabular-nums">{value}</dd>
    </div>
  );
}
