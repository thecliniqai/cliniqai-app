import type { BillingProvider, ProviderPayment } from "./provider";
import { PROVIDER_ID_PATTERN } from "./provider";
import type { ProviderSnapshot } from "./lifecycle";
import { toSnapshot } from "./snapshot";

/**
 * One provider read (V2-13b; SUB §10.1 "API as truth"): the subscription plus the payment of its newest invoice that has one, as the
 * snapshot `billing_internal.apply_provider_state` takes. Shared by the sync job and the owner checkout actions (13B-02).
 */
export async function latestPayment(provider: BillingProvider, subscriptionId: string, signal?: AbortSignal): Promise<ProviderPayment | null> {
  const invoices = await provider.fetchInvoices(subscriptionId, signal ? { signal } : undefined);
  const withPayment = invoices.find((i) => i.payment_id !== null && PROVIDER_ID_PATTERN.test(i.payment_id));
  if (!withPayment?.payment_id) return null;
  return provider.fetchPayment(withPayment.payment_id, signal ? { signal } : undefined);
}

export async function fetchProviderSnapshot(
  provider: BillingProvider,
  subscriptionId: string,
  now: Date,
  signal?: AbortSignal,
): Promise<ProviderSnapshot> {
  const subscription = await provider.fetchSubscription(subscriptionId, signal ? { signal } : undefined);
  const payment = await latestPayment(provider, subscriptionId, signal);
  return toSnapshot(subscription, payment, now);
}
