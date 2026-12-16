import { createClient } from "@/lib/supabase/server";
import { requireAccessDestination } from "@/lib/auth/access-page";
import { LOCKED_OWNER_PATH } from "@/lib/auth/access-redirect";
import { readBillingOverview } from "@/features/subscriptions/queries";
import { AccessFact, AccessPageShell, formatIstDateTime } from "@/components/subscription/access-page-shell";
import { en } from "@/messages/en";
import { serverEnv } from "@/lib/env-server";
import { InvoiceList, type InvoiceRow } from "@/components/subscription/invoice-list";
import { DeleteClinicSection, ExportSection } from "@/components/subscription/export-section";
import { CheckPaymentStatusButton, PayNowButton } from "@/components/subscription/pay-now";
import { formatINR } from "@/lib/money/format";
import { log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { hasRole } from "@/lib/permissions";

export const dynamic = "force-dynamic";

function istDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

/**
 * `/billing/locked` (V2-05 05-10b; SUB-02, SUB §7.2 item 3; CLQ-23, SUB §8.2): the owner's and admin's page while the clinic is
 * locked (or its level is unreadable). Shows the clinic, the plan, the amount due (the price the renewal charges, from the plan
 * price data, never a constant), when it was due and when access ended, and that the data is safe. Actions:
 * - owner: "Pay ₹X and restart AutoPay" (one checkout: a new subscription and mandate with an immediate first charge; the old
 *   subscription is cancelled once it succeeds; the clinic opens once the payment is confirmed), "Download your data" (the tenant
 *   export, DPDP) and the clinic deletion request;
 * - owner and admin: "Check payment status" (a provider re-fetch: a late successful debit or retry unlocks the clinic) and the GST
 *   invoices. Paying and the export are the owner's alone (DR7; the export RPC requires the owner): the admin is told so.
 * Reads only what a locked owner/admin may read: `tenants` (member helper), `my_billing_overview` (billing helper, the clinic's
 * effective state) and `saas_invoices` (billing scope, RLS). Everyone else is redirected by `requireAccessDestination`.
 */
export default async function LockedOwnerPage() {
  const { membership } = await requireAccessDestination(LOCKED_OWNER_PATH);
  const t = en.subscription.locked;

  const supabase = await createClient();
  const { data: tenant } = await supabase
    .from("tenants")
    .select("name")
    .eq("id", membership.tenantId)
    .maybeSingle<{ name: string }>();

  // A purged clinic (level `none`) has no billing access: the page still renders, without the subscription facts.
  const overview = await readBillingOverview(supabase);
  if (!overview) log.warn({ event: "billing.locked_page.subscription_unavailable", requestId: await getRequestId() });
  // V2-13b 13B-05: the clinic's invoices stay downloadable while locked (billing scope, RLS).
  const { data: invoices } = await supabase
    .from("saas_invoices")
    .select("id, number, doc_type, issued_at, total_paise")
    .order("issued_at", { ascending: false })
    .limit(24);

  const isOwner = hasRole(membership.roles, "owner");
  const renewable = overview !== null && (overview.status === "expired" || overview.status === "archived");
  const price = overview?.price ?? null;
  const amount = price ? formatINR(price.chargePaise) : null;
  const endedAt = overview?.expiredAt ?? overview?.accessEndsAt ?? null;
  const provider = serverEnv().BILLING_PROVIDER === "fake" ? "fake" : "razorpay";

  return (
    <AccessPageShell testId="billing-locked" title={t.title}>
      <p>{t.intro}</p>
      <dl className="divide-y divide-border" data-testid="billing-locked-facts">
        <AccessFact label={t.clinic}>{tenant?.name ?? t.unknown}</AccessFact>
        <AccessFact label={t.plan}>{price?.planName ?? t.unknown}</AccessFact>
        <AccessFact label={t.status}>{overview ? en.subscription.status[overview.status] : t.unknown}</AccessFact>
        {renewable && price && amount ? (
          <AccessFact label={t.amount_due}>
            <span className="tabular-nums" data-testid="billing-locked-amount">
              {amount} ({formatINR(price.basePaise)} + GST)
            </span>
          </AccessFact>
        ) : null}
        {overview?.pastDueSince ? (
          <AccessFact label={t.due_on}>
            <span className="tabular-nums" data-testid="billing-locked-due">
              {istDate(overview.pastDueSince)}
            </span>
          </AccessFact>
        ) : null}
        <AccessFact label={t.access_ended}>
          {endedAt ? <span className="tabular-nums">{formatIstDateTime(endedAt)}</span> : t.unknown}
        </AccessFact>
      </dl>
      <p className="rounded-lg bg-sunken px-3 py-2" role="note">
        {t.data_safe}
      </p>
      {renewable && isOwner && amount ? (
        <section aria-labelledby="locked-pay-heading" className="space-y-2" data-testid="billing-locked-pay">
          <h2 id="locked-pay-heading" className="text-base font-semibold text-fg">
            {t.pay_title}
          </h2>
          <p>{t.pay_body}</p>
          <PayNowButton
            provider={provider}
            mode="repurchase"
            label={t.pay_button.replace("{amount}", amount)}
            testId="billing-repurchase"
            messagesId="locked-pay"
            leaveTo="/today"
          />
        </section>
      ) : null}
      {overview && overview.status !== "purged" && overview.status !== "incomplete" ? (
        <CheckPaymentStatusButton testId="billing-check-status" messagesId="locked-check" leaveTo="/today" />
      ) : null}
      {!isOwner ? (
        <p data-testid="billing-locked-owner-only">{t.owner_only}</p>
      ) : !renewable && overview ? (
        <p>{t.no_renewal}</p>
      ) : null}
      <InvoiceList invoices={(invoices ?? []) as InvoiceRow[]} />
      {isOwner && renewable ? (
        <>
          <ExportSection />
          <DeleteClinicSection tenantId={membership.tenantId} />
        </>
      ) : null}
    </AccessPageShell>
  );
}
