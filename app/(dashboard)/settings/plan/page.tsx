import { Badge, type BadgeColor } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { CreditCard } from "lucide-react";
import { withPageAuth } from "@/lib/auth/page";
import { createClient } from "@/lib/supabase/server";
import { readBillingOverview, type SubscriptionStatus } from "@/features/subscriptions/queries";
import { formatINR } from "@/lib/money/format";
import { serverEnv } from "@/lib/env-server";
import { BillingActions } from "@/components/subscription/billing-actions";
import { InvoiceList, type InvoiceRow } from "@/components/subscription/invoice-list";
import { parseRefunds, RefundList } from "@/components/subscription/refund-list";
import { DeleteClinicSection, ExportSection } from "@/components/subscription/export-section";
import { AiComingSoonRow } from "@/components/clinical/ai-coming-soon-row";
import { couponLine } from "@/features/subscriptions/coupon-copy";
import { hasRole, parseRoleSet } from "@/lib/permissions";

/**
 * Settings → Plan & billing (V2-13b 13B-05; SUB §5.1 step 5, §5.3, §8.2; DR7 the owner manages billing alone). Owner/admin read it;
 * the owner acts: cancel (trial: "continues until …; you will not be charged"; paid: "access until …"), resume, change the payment
 * method. Every price reads "₹1,499 + GST (₹1,768.82)"; the AI row says "Coming soon" with no price and no buy control (PO-21).
 * Times in IST (SUB §10.3).
 */

const STATUS_LABEL: Record<SubscriptionStatus, { label: string; color: BadgeColor }> = {
  incomplete: { label: "Setup incomplete", color: "warning" },
  trialing: { label: "Free trial", color: "info" },
  active: { label: "Active", color: "success" },
  past_due: { label: "Payment due", color: "warning" },
  expired: { label: "Expired", color: "error" },
  archived: { label: "Archived", color: "error" },
  purged: { label: "Closed", color: "gray" },
};

function istDateTime(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

function Row({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) {
  return (
    <div className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid={testId}>
      <dt className="text-sm text-fg-muted">{label}</dt>
      <dd className="text-sm font-medium text-fg">{children}</dd>
    </div>
  );
}

function statusLine(o: NonNullable<Awaited<ReturnType<typeof readBillingOverview>>>, charge: string): string {
  const method = o.mandateDisplay ? ` via ${o.mandateMethod === "card" ? "card" : "UPI AutoPay"} (${o.mandateDisplay})` : "";
  // 13B-06 (SUB §14.4): a coupon-deferred first debit after the trial.
  const freeAfterTrial = o.fundedUntil && o.trialEnd && Date.parse(o.fundedUntil) > Date.parse(o.trialEnd) ? o.fundedUntil : null;
  if (o.status === "trialing" && o.trialEnd) {
    if (o.cancelAtPeriodEnd) return `Your trial continues until ${istDateTime(o.trialEnd)}; you will not be charged.`;
    return freeAfterTrial
      ? `Free trial until ${istDateTime(o.trialEnd)}, then free until ${istDateTime(freeAfterTrial)} with your offer, then ₹1,499 + GST (${charge}) per month${method}. Cancel anytime.`
      : `Free trial until ${istDateTime(o.trialEnd)}, then ₹1,499 + GST (${charge}) per month${method}. Cancel anytime.`;
  }
  if (o.status === "active" && o.currentPeriodEnd) {
    if (o.cancelAtPeriodEnd) return `Cancelled: access until ${istDateTime(o.currentPeriodEnd)}. You will not be charged again.`;
    return o.fundedBy === "coupon"
      ? `Free until ${istDateTime(o.currentPeriodEnd)} with your offer, then ₹1,499 + GST (${charge}) per month${method}. Cancel anytime.`
      : `₹1,499 + GST (${charge}) per month${method}. Next debit on ${istDateTime(o.currentPeriodEnd)}. Cancel anytime.`;
  }
  if (o.status === "past_due") {
    return `The last payment failed. Access continues until ${o.accessEndsAt ? istDateTime(o.accessEndsAt) : "the bank's last retry"}; update the payment method.`;
  }
  return "";
}

async function BillingSettingsPage() {
  const supabase = await createClient();
  const overview = await readBillingOverview(supabase);
  if (!overview) {
    return (
      <Card className="max-w-3xl border-danger-border/30 bg-danger-bg/50">
        <CardContent className="p-6">
          <h2 className="text-base font-bold text-danger-fg">Access Denied</h2>
          <p className="text-xs text-danger-fg mt-1">Billing details are restricted to Clinic Owners and Administrators.</p>
        </CardContent>
      </Card>
    );
  }
  const { data: invoices } = await supabase
    .from("saas_invoices")
    .select("id, number, doc_type, issued_at, total_paise")
    .order("issued_at", { ascending: false })
    .limit(24);
  // 13C-05 (13b-ii FF-17): the clinic's refunds beside the credit notes (a failed read shows none; the invoices still render).
  const { data: refundData } = await supabase.rpc("my_saas_refunds");
  const refunds = parseRefunds(refundData);
  const charge = formatINR(overview.price?.chargePaise ?? 176_882);
  const { data: me } = await supabase.auth.getClaims();
  const userId = (me?.claims as { sub?: string } | undefined)?.sub;
  const { data: membership } = await supabase
    .from("memberships")
    .select("roles")
    .eq("tenant_id", overview.tenantId)
    .eq("user_id", userId ?? "")
    .eq("status", "active")
    .maybeSingle<{ roles: unknown }>();
  // CLQ-19: decided on the role set (owner is never combined with another role).
  const isOwner = hasRole(parseRoleSet(membership?.roles) ?? [], "owner");

  return (
    <div className="space-y-6 max-w-3xl" data-testid="billing-settings">
      <div className="pb-2 border-b border-border">
        <h1 className="text-2xl font-bold tracking-tight text-fg">Plan & billing</h1>
        <p className="text-sm text-fg-secondary mt-0.5">Your clinic&apos;s subscription, payment method and GST invoices.</p>
      </div>

      <Card>
        <CardHeader>
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-accent-subtle flex items-center justify-center text-accent-fg border border-accent-border">
              <CreditCard className="w-4 h-4" aria-hidden="true" />
            </div>
            <div>
              <CardTitle>Standard plan</CardTitle>
              <CardDescription>₹1,499 + GST ({charge}) per month</CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-fg" data-testid="billing-status-line">
            {statusLine(overview, charge)}
          </p>
          <dl className="divide-y divide-border-subtle mt-3" data-testid="subscription-overview">
            <Row label="Status">
              <Badge color={STATUS_LABEL[overview.status].color} size="sm">
                {STATUS_LABEL[overview.status].label}
              </Badge>
            </Row>
            {overview.mandateDisplay ? (
              <Row label="Payment method">
                {overview.mandateMethod === "card" ? "Card" : "UPI AutoPay"} ({overview.mandateDisplay})
              </Row>
            ) : null}
            {overview.accessEndsAt ? <Row label="Access until">{istDateTime(overview.accessEndsAt)}</Row> : null}
            {couponLine(overview.coupon) ? (
              <Row label="Offer" testId="billing-coupon-line">
                {couponLine(overview.coupon)}
              </Row>
            ) : null}
          </dl>
          {/* SUB-08 / PO-21: the shared AI row (no price, no button); kept away from the price card text (L1-R6). */}
          <div data-testid="billing-ai-row">
            <AiComingSoonRow />
          </div>
          {isOwner ? (
            <BillingActions
              provider={serverEnv().BILLING_PROVIDER === "fake" ? "fake" : "razorpay"}
              status={overview.status}
              cancelAtPeriodEnd={overview.cancelAtPeriodEnd}
              inTrial={overview.status === "trialing"}
              version={overview.version}
              hasCoupon={overview.coupon?.status === "applied"}
              reconfirm={overview.coupon?.reconfirm === true}
              discountEndsOnChange={
                overview.coupon?.status === "applied" &&
                (overview.coupon.kind === "percent" || overview.coupon.kind === "amount") &&
                overview.coupon.duration !== "forever"
              }
              discountEndsOnResume={
                overview.coupon?.status === "applied" &&
                (overview.coupon.kind === "percent" || overview.coupon.kind === "amount") &&
                overview.coupon.duration !== "forever" &&
                overview.coupon.cyclesUsed > 0
              }
            />
          ) : (
            <p className="mt-4 text-xs text-fg-muted">Only the clinic owner can change the subscription.</p>
          )}
        </CardContent>
      </Card>

      <InvoiceList invoices={(invoices ?? []) as InvoiceRow[]} />
      <RefundList refunds={refunds} />
      {/* V2-13c 13C-03 (SUB §6.5): the owner's whole-clinic data export. */}
      {isOwner && overview.status !== "incomplete" && overview.status !== "purged" ? <ExportSection /> : null}
      {isOwner && overview.status !== "incomplete" && overview.status !== "purged" ? <DeleteClinicSection tenantId={overview.tenantId} /> : null}
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(BillingSettingsPage);
