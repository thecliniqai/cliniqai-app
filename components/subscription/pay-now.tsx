"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { FormMessage } from "@/components/auth/auth-form-parts";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { reauthOutcomeMessage, recentAuthRefusal } from "@/lib/auth/recent-auth-rules";
import { CheckoutModal, type CheckoutResult } from "@/components/subscription/checkout-modal";
import {
  checkPaymentStatusAction,
  startReplacementAction,
  verifyReplacementAction,
  type ReplacementMode,
} from "@/features/subscriptions/commands";
import { en } from "@/messages/en";

/**
 * CLQ-23: the owner's replacement checkout (SUB §8.2: a new subscription and mandate; the old one is cancelled once it succeeds),
 * shared by the subscription controls, the payment-due banner and the locked page.
 *
 * Idempotency (a double click gives one provider subscription): one `clientRequestId` per mode for the life of the screen, sent with
 * every Start; the server claims it before it creates anything, and the same id again reopens the same subscription. A ref also
 * drops a second click while the first is in flight (React state is not updated between two clicks of one double click).
 *
 * CLQ-31: Start and Verify need recent authentication (`billing.mandate.change`, D-11). Both run through `useRecentAuth().guarded`:
 * a refusal opens the re-auth dialog (password, or a code for TOTP users) and the call runs once more after the proof, with the
 * same request id (the refused call claimed nothing). The dialog renders with `modal`; `guarded` is returned so the screen's other
 * D-11 controls (the subscription cancel) share the one dialog.
 */
function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function useReplacementCheckout(provider: "razorpay" | "fake", onPaid: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checkout, setCheckout] = useState<{ subscriptionId: string; keyId: string | null } | null>(null);
  const inFlight = useRef(false);
  const requestIds = useRef(new Map<ReplacementMode, string>());
  const { guarded, dialog } = useRecentAuth();

  const start = useCallback(async (mode: ReplacementMode) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    let requestId = requestIds.current.get(mode);
    if (!requestId) {
      requestId = newRequestId();
      requestIds.current.set(mode, requestId);
    }
    try {
      const id = requestId;
      const result = await guarded(() => startReplacementAction(mode, id));
      if (!result.ok) {
        setError(reauthOutcomeMessage(result, result.message));
        return;
      }
      if (result.state === "started") {
        onPaid();
        return;
      }
      if (result.state !== "checkout") {
        // Review L2: a new click after a non-checkout answer is a new request (a stale claim never sticks to this screen).
        requestIds.current.delete(mode);
        setNotice(en.subscription.payment_due.pending);
        return;
      }
      setCheckout({ subscriptionId: result.subscriptionId, keyId: result.keyId });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [guarded, onPaid]);

  const done = useCallback(async (outcome: CheckoutResult) => {
    setCheckout(null);
    if (outcome.kind !== "paid") return;
    inFlight.current = true;
    setBusy(true);
    try {
      const verified = await guarded(() => verifyReplacementAction(outcome.result));
      if (!verified.ok) {
        // CLQ-31 review: the payment went through but the confirmation was not proved (dialog closed): the webhook or "Check
        // payment status" completes it from provider truth, so say that rather than an error.
        if (recentAuthRefusal(verified)) setNotice(en.subscription.payment_due.pending);
        else setError(verified.message);
        return;
      }
      requestIds.current.clear();
      onPaid();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [guarded, onPaid]);

  const modal = (
    <>
      {checkout ? <CheckoutModal provider={provider} keyId={checkout.keyId} subscriptionId={checkout.subscriptionId} onDone={done} /> : null}
      {dialog}
    </>
  );
  return { busy: busy || checkout !== null, error, notice, start, modal, guarded, setError, setNotice };
}

/** After a payment: a locked page leaves for Today (a hard navigation: the layout reads the new access level); elsewhere a refresh. */
function useAfterPaid(leaveTo: string | null) {
  const router = useRouter();
  return useCallback(() => {
    if (leaveTo) {
      window.location.assign(leaveTo);
      return;
    }
    router.refresh();
  }, [leaveTo, router]);
}

/** "Pay now and restart AutoPay" (past due: a method change starting at once) or "Pay ₹X and restart AutoPay" (locked: re-purchase). */
export function PayNowButton(props: {
  provider: "razorpay" | "fake";
  mode: Extract<ReplacementMode, "change_method" | "repurchase">;
  label: string;
  testId: string;
  /** Where to go once the payment is confirmed (the locked page: "/today"); null refreshes the current page. */
  leaveTo?: string | null;
  size?: "sm" | "md";
  messagesId: string;
}) {
  const after = useAfterPaid(props.leaveTo ?? null);
  const { busy, error, notice, start, modal } = useReplacementCheckout(props.provider, after);
  return (
    <div className="space-y-2">
      <FormMessage id={`${props.messagesId}-error`} tone="error" message={error} />
      <FormMessage id={`${props.messagesId}-notice`} tone="info" message={notice} />
      <Button variant="primary" size={props.size} loading={busy} onClick={() => void start(props.mode)} data-testid={props.testId}>
        {props.label}
      </Button>
      {modal}
    </div>
  );
}

/** "Check payment status": a provider re-fetch for the session's clinic (owner or admin); unlocks at once on a late success. */
export function CheckPaymentStatusButton(props: { leaveTo?: string | null; testId: string; messagesId: string; size?: "sm" | "md" }) {
  const t = en.subscription.payment_due;
  const after = useAfterPaid(props.leaveTo ?? null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "error" | "info"; text: string } | null>(null);
  const inFlight = useRef(false);
  const check = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const result = await checkPaymentStatusAction();
      if (!result.ok) return setMessage({ tone: "error", text: result.message });
      if (result.throttled) return setMessage({ tone: "info", text: t.status_throttled });
      if (result.status === "active") {
        setMessage({ tone: "info", text: t.status_paid });
        after();
        return;
      }
      setMessage({ tone: "info", text: t.status_unchanged });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <FormMessage id={`${props.messagesId}-status`} tone={message?.tone ?? "info"} message={message?.text ?? null} />
      <Button variant="secondary" size={props.size} loading={busy} onClick={() => void check()} data-testid={props.testId}>
        {t.check_status}
      </Button>
    </div>
  );
}
