import { CircleSlash, RotateCcw, ShieldCheck } from "lucide-react";
import { en } from "@/messages/en";

/**
 * CLQ-13 step 3 trust lines, directly under the pay button (PO D9 ii-iii): the ₹5 refund (trial only), who handles the payment
 * (text only, no Razorpay logo), and how to cancel. No reminder-email promise (D12).
 */
export function TrustNotes({ trialEligible }: { trialEligible: boolean }) {
  const t = en.onboarding.plan;
  return (
    <ul className="grid gap-2 text-body-sm text-fg-secondary" data-testid="trust-notes">
      {trialEligible ? (
        <li className="flex items-start gap-2">
          <RotateCcw aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-icon" strokeWidth={1.75} />
          <span>
            <strong className="font-semibold text-fg">{t.trust_refund_strong}</strong> {t.trust_refund}
          </span>
        </li>
      ) : null}
      <li className="flex items-start gap-2">
        <ShieldCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-icon" strokeWidth={1.75} />
        <span>{t.trust_razorpay}</span>
      </li>
      <li className="flex items-start gap-2">
        <CircleSlash aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-fg-icon" strokeWidth={1.75} />
        <span>{trialEligible ? t.trust_cancel_trial : t.trust_cancel}</span>
      </li>
    </ul>
  );
}
