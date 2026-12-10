"use client";

import React, { useEffect, useRef, useState } from "react";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { PRODUCT_NAME } from "@/lib/design/brand";

/**
 * The mandate checkout (V2-13b 13B-02, D-19; SUB §5.4): Razorpay Standard Checkout as an in-page modal (`handler`, no
 * `callback_url`, so an installed app never navigates away), or, with BILLING_PROVIDER=fake (local tiers only), a same-shaped modal
 * that authorises through the Fake's dev control route. Either way the result is only `payment_id | subscription_id | signature`,
 * which the server verifies and then confirms with a provider fetch.
 */

export type CheckoutResult =
  | { kind: "paid"; result: { paymentId: string; subscriptionId: string; signature: string } }
  | { kind: "dismissed" };

type RazorpayResponse = { razorpay_payment_id: string; razorpay_subscription_id: string; razorpay_signature: string };
type RazorpayCtor = new (options: Record<string, unknown>) => { open(): void };

const RAZORPAY_SCRIPT = "https://checkout.razorpay.com/v1/checkout.js";

function loadRazorpay(): Promise<RazorpayCtor | null> {
  const w = window as unknown as { Razorpay?: RazorpayCtor };
  if (w.Razorpay) return Promise.resolve(w.Razorpay);
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = RAZORPAY_SCRIPT;
    script.async = true;
    script.onload = () => resolve((window as unknown as { Razorpay?: RazorpayCtor }).Razorpay ?? null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });
}

function toResult(r: RazorpayResponse): CheckoutResult {
  return {
    kind: "paid",
    result: { paymentId: r.razorpay_payment_id, subscriptionId: r.razorpay_subscription_id, signature: r.razorpay_signature },
  };
}

export function CheckoutModal(props: {
  provider: "razorpay" | "fake";
  keyId: string | null;
  subscriptionId: string;
  onDone: (result: CheckoutResult) => void;
}) {
  if (props.provider === "fake") return <FakeCheckout subscriptionId={props.subscriptionId} onDone={props.onDone} />;
  return <RazorpayCheckout keyId={props.keyId} subscriptionId={props.subscriptionId} onDone={props.onDone} />;
}

function RazorpayCheckout({ keyId, subscriptionId, onDone }: { keyId: string | null; subscriptionId: string; onDone: (r: CheckoutResult) => void }) {
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    void loadRazorpay().then((Razorpay) => {
      if (!Razorpay || !keyId) {
        onDone({ kind: "dismissed" });
        return;
      }
      new Razorpay({
        key: keyId,
        subscription_id: subscriptionId,
        // CLQ-13 D10: the sheet carries the product name (lib/design/brand.ts).
        name: PRODUCT_NAME,
        description: "Standard plan",
        handler: (response: RazorpayResponse) => onDone(toResult(response)),
        modal: { ondismiss: () => onDone({ kind: "dismissed" }), confirm_close: true },
      }).open();
    });
  }, [keyId, subscriptionId, onDone]);
  return null;
}

function FakeCheckout({ subscriptionId, onDone }: { subscriptionId: string; onDone: (r: CheckoutResult) => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const approve = async (method: "upi" | "card") => {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch("/api/dev/billing-fake", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "checkout_authorize", subscriptionId, method }),
      });
      if (!res.ok) throw new Error("fake checkout refused");
      onDone(toResult((await res.json()) as RazorpayResponse));
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => (!open && !busy ? onDone({ kind: "dismissed" }) : undefined)}>
      <DialogContent data-testid="checkout-modal">
        <DialogHeader>
          <DialogTitle>Set up AutoPay</DialogTitle>
          <DialogDescription>Test checkout (local only). Approve the ₹5 verification to authorise the mandate.</DialogDescription>
        </DialogHeader>
        <DialogBody>{failed ? <p role="alert">The test checkout failed. Try again.</p> : null}</DialogBody>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={() => onDone({ kind: "dismissed" })} data-testid="checkout-dismiss">
            Close
          </Button>
          <Button variant="secondary" loading={busy} onClick={() => approve("card")} data-testid="checkout-approve-card">
            Card
          </Button>
          <Button variant="primary" loading={busy} onClick={() => approve("upi")} data-testid="checkout-approve">
            Approve with UPI
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
