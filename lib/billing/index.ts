import "server-only";

/**
 * The configured billing provider (V2-13b 13B-01; D-1, D-2). `BILLING_PROVIDER=fake` (the default outside staging/production;
 * refused in production by the env schema) → the in-process Fake on the billing clock; otherwise Razorpay with the env keys, or
 * `billing_not_configured` when they are missing (fail closed: no subscription can be created or synced).
 */
import { serverEnv } from "@/lib/env-server";
import { billingNow } from "./clock";
import { FakeBillingProvider } from "./fake-provider";
import { BillingProviderError, type BillingProvider } from "./provider";
import { RazorpayProvider } from "./razorpay";

export function getBillingProvider(): BillingProvider {
  const env = serverEnv();
  if (env.BILLING_PROVIDER === "fake") {
    return new FakeBillingProvider({ now: billingNow, webhookSecret: env.RAZORPAY_WEBHOOK_SECRET });
  }
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw new BillingProviderError("billing_not_configured", false);
  return new RazorpayProvider({
    keyId: env.RAZORPAY_KEY_ID,
    keySecret: env.RAZORPAY_KEY_SECRET,
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
  });
}

/** The Fake of this process, or null when the provider is not the Fake (the dev control route 404s then). */
export function getFakeBillingProvider(): FakeBillingProvider | null {
  const provider = getBillingProvider();
  return provider instanceof FakeBillingProvider ? provider : null;
}
