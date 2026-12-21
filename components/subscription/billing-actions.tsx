"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { FormMessage } from "@/components/auth/auth-form-parts";
import { useReplacementCheckout } from "@/components/subscription/pay-now";
import { reauthOutcomeMessage } from "@/lib/auth/recent-auth-rules";
import { cancelSubscriptionAction } from "@/features/subscriptions/commands";
import { en } from "@/messages/en";

/**
 * V2-13b 13B-05: the owner's subscription controls (SUB §5.3, §8.2): cancel (with the trial/paid wording), resume after a cancel,
 * change the payment method, and re-purchase from the locked page. Every change opens the same checkout modal as onboarding; the
 * server verifies the result and completes the change from provider truth. A recent-authentication refusal opens the re-auth dialog
 * (CLQ-31) and the action continues after the proof; any other refusal (stale state) is shown.
 */
export function BillingActions(props: {
  provider: "razorpay" | "fake";
  status: string;
  cancelAtPeriodEnd: boolean;
  inTrial: boolean;
  version: number;
  repurchaseOnly?: boolean;
  /** 13B-06 (SUB §14.6): a live coupon (the cancel screen says unused free time ends with the access). */
  hasCoupon?: boolean;
  /** 13B-06 (SUB §14.5 step 6): the platform admin attached an offer: the owner re-confirms AutoPay to apply it. */
  reconfirm?: boolean;
  /** 13B-06: a once/repeating discount does not carry to a new mandate: the method change warns first. */
  discountEndsOnChange?: boolean;
  /** 13B-08b (ADV-3, ISO-4): a once/repeating discount already in use does not carry to the resumed mandate either. */
  discountEndsOnResume?: boolean;
}) {
  const tc = en.subscription.coupon;
  const router = useRouter();
  const repurchaseOnly = props.repurchaseOnly === true;
  const afterPaid = useCallback(() => {
    if (repurchaseOnly) {
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/today");
      return;
    }
    router.refresh();
  }, [repurchaseOnly, router]);
  // CLQ-23: one request id per mode (a double click creates one provider subscription); see components/subscription/pay-now.tsx.
  const replacement = useReplacementCheckout(props.provider, afterPaid);
  const { start, modal, guarded, setError, setNotice } = replacement;
  const [cancelBusy, setCancelBusy] = useState(false);
  const busy = replacement.busy || cancelBusy;
  const { error, notice } = replacement;

  const cancel = async () => {
    setCancelBusy(true);
    setError(null);
    // CLQ-31: D-11 recent authentication; a refusal opens the re-auth dialog and the cancel runs once more after the proof.
    let result: Awaited<ReturnType<typeof cancelSubscriptionAction>>;
    try {
      result = await guarded(() => cancelSubscriptionAction({ expectedVersion: props.version }));
    } finally {
      setCancelBusy(false);
    }
    if (!result.ok) return setError(reauthOutcomeMessage(result, result.message));
    setNotice(result.message);
    router.refresh();
  };

  const canCancel = !repurchaseOnly && (props.status === "trialing" || props.status === "active") && !props.cancelAtPeriodEnd;
  const canResume = !repurchaseOnly && (props.status === "trialing" || props.status === "active") && props.cancelAtPeriodEnd;
  const canChange = !repurchaseOnly && ["trialing", "active"].includes(props.status) && !props.cancelAtPeriodEnd;
  // CLQ-23 (SUB §6.3 T3/T4): past due, the method change starts at once: its first charge is the debit that failed.
  const canPayNow = !repurchaseOnly && props.status === "past_due" && !props.cancelAtPeriodEnd;
  const canRepurchase = props.status === "expired" || props.status === "archived";

  const canReconfirm = !props.repurchaseOnly && props.reconfirm === true && canChange;

  return (
    <div className="mt-4 space-y-3" data-testid="billing-actions">
      <FormMessage id="billing-actions-error" tone="error" message={error} />
      <FormMessage id="billing-actions-notice" tone="info" message={notice} />
      {canReconfirm ? (
        <section aria-labelledby="reconfirm-heading" className="rounded-lg border border-accent-border bg-accent-subtle p-3" data-testid="billing-reconfirm-banner">
          <h2 id="reconfirm-heading" className="text-sm font-semibold text-fg">
            {tc.reconfirm_title}
          </h2>
          <p className="mt-1 text-sm text-fg-secondary">{tc.reconfirm_body}</p>
          <Button variant="primary" className="mt-2" loading={busy} onClick={() => start("reconfirm")} data-testid="billing-reconfirm">
            {tc.reconfirm_button}
          </Button>
        </section>
      ) : null}
      {canResume && props.discountEndsOnResume ? (
        <p className="text-xs text-fg-muted" data-testid="billing-resume-forfeit">
          {tc.resume_forfeit}
        </p>
      ) : null}
      {(canChange || canPayNow) && props.discountEndsOnChange ? (
        <p className="text-xs text-fg-muted" data-testid="billing-change-method-forfeit">
          {tc.change_method_forfeit}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canRepurchase ? (
          <Button variant="primary" loading={busy} onClick={() => start("repurchase")} data-testid="billing-repurchase">
            Renew: ₹1,499 + GST per month
          </Button>
        ) : null}
        {canResume ? (
          <Button variant="primary" loading={busy} onClick={() => start("resume")} data-testid="billing-resume">
            Resume subscription
          </Button>
        ) : null}
        {canPayNow ? (
          <Button variant="primary" loading={busy} onClick={() => start("change_method")} data-testid="billing-pay-now">
            {en.subscription.payment_due.pay_now}
          </Button>
        ) : null}
        {canChange ? (
          <Button variant="secondary" loading={busy} onClick={() => start("change_method")} data-testid="billing-change-method">
            Change payment method
          </Button>
        ) : null}
        {canCancel ? (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="secondary" disabled={busy} data-testid="billing-cancel">
                Cancel subscription
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <div>
                <AlertDialogTitle>Cancel the subscription?</AlertDialogTitle>
                <AlertDialogDescription>
                  {props.inTrial
                    ? "Your trial continues until its end date; you will not be charged."
                    : "Access continues until the end of the paid period; you will not be charged again. There is no refund for the running period."}
                  {props.hasCoupon ? <span className="mt-2 block" data-testid="billing-cancel-forfeit">{tc.cancel_forfeit}</span> : null}
                </AlertDialogDescription>
              </div>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep subscription</AlertDialogCancel>
                <AlertDialogAction onClick={cancel} data-testid="billing-cancel-confirm">
                  Cancel subscription
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : null}
      </div>
      {modal}
    </div>
  );
}
