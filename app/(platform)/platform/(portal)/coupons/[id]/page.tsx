import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePlatformPortal } from "@/features/platform/guard";
import { couponDetail } from "@/features/platform/coupon-queries";
import { plansCatalogue } from "@/features/platform/queries";
import { CouponStatusDialog, GenerateCodesForm, RegisterOfferDialog, RevokeRedemptionDialog } from "@/features/platform/coupon-forms";
import { formatPlatformDate } from "@/features/platform/format";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatINR } from "@/lib/money/format";

export const dynamic = "force-dynamic";

/**
 * V2-13c 13C-05 (SUB-COUPON-06; SUB §14.3, §14.4): one campaign: its terms, code counts by status (a code is shown only when it is
 * generated), provider offers, redemptions with the clinic name; generate codes (CSV in the browser), register an offer, pause /
 * activate / archive, revoke a redemption. Every write is a platform.* RPC (actor rule, aal2, audited).
 */
export default async function PlatformCouponPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePlatformPortal();
  const { id } = await params;
  const detail = await couponDetail(id);
  if (!detail) notFound();
  const { coupon } = detail;
  const needsOffers = coupon.kind === "percent" || coupon.kind === "amount";
  const prices = needsOffers
    ? (await plansCatalogue()).plans.flatMap((p) =>
        p.prices
          .filter((x) => x.billingModel === "flat_recurring" && x.hasProviderPlan && (!x.activeUntil || new Date(x.activeUntil) > new Date()))
          .map((x) => ({ id: x.id, label: `${p.name}: ${formatINR(x.baseAmountPaise)} + GST` })),
      )
    : [];
  const value =
    coupon.kind === "percent" && coupon.percentBp !== null
      ? `${coupon.percentBp / 100}% off`
      : coupon.kind === "amount" && coupon.amountOffPaise !== null
        ? `${formatINR(coupon.amountOffPaise)} off`
        : coupon.kind === "free_cycles"
          ? `${coupon.freeCycles} free months`
          : coupon.kind === "trial_extension"
            ? `${coupon.trialExtraDays} extra trial days`
            : coupon.freeUntil
              ? `Free until ${formatPlatformDate(coupon.freeUntil)}`
              : "";
  const total = Object.values(detail.codes).reduce((a, b) => a + b, 0);

  return (
    <div className="space-y-6" data-platform-coupon={coupon.id}>
      <Link href="/platform/coupons" className="text-body-sm text-accent underline-offset-2 hover:underline">
        All coupons
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-title-1 font-semibold break-words">{coupon.name}</h1>
          <div className="flex flex-wrap gap-2">
            <Badge color="gray">{coupon.kind}</Badge>
            <Badge color="gray">{coupon.purpose}</Badge>
            <Badge color={coupon.status === "active" ? "success" : "gray"} data-coupon-status={coupon.status}>
              {coupon.status}
            </Badge>
          </div>
          <p className="text-body-sm">{value}</p>
          <p className="text-body-sm text-fg-muted">
            Redeem by {coupon.validTo ? formatPlatformDate(coupon.validTo) : ""}
            {coupon.maxRedemptions !== null ? ` · at most ${coupon.maxRedemptions} redemptions` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {coupon.status !== "active" && coupon.status !== "archived" ? <CouponStatusDialog couponId={coupon.id} status="active" /> : null}
          {coupon.status === "active" ? <CouponStatusDialog couponId={coupon.id} status="paused" /> : null}
          {coupon.status !== "archived" ? <CouponStatusDialog couponId={coupon.id} status="archived" /> : null}
        </div>
      </div>

      <section aria-labelledby="coupon-codes" className="space-y-2">
        <h2 id="coupon-codes" className="text-title-3 font-semibold">
          Codes
        </h2>
        <p className="text-body-sm" data-code-counts>
          {total} codes
          {Object.entries(detail.codes).map(([status, n]) => ` · ${n} ${status}`)}
          {detail.assignedCodes > 0 ? ` · ${detail.assignedCodes} assigned to an email` : ""}
        </p>
        {coupon.status !== "archived" ? <GenerateCodesForm couponId={coupon.id} couponName={coupon.name} /> : null}
      </section>

      {needsOffers ? (
        <section aria-labelledby="coupon-offers" className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="coupon-offers" className="text-title-3 font-semibold">
              Provider offers
            </h2>
            {prices.length > 0 && coupon.status !== "archived" ? <RegisterOfferDialog couponId={coupon.id} prices={prices} /> : null}
          </div>
          {detail.offers.length === 0 ? (
            <p className="text-body-sm text-fg-muted">No offers registered. The campaign can&apos;t be activated until both supply types have one.</p>
          ) : (
            <ul className="space-y-1 text-body-sm">
              {detail.offers.map((o) => (
                <li key={o.id}>
                  {o.supplyType}: {o.providerOfferId} · {formatINR(o.offerAmountPaise)} · {o.redemptionType}
                  {o.cycles !== null ? ` (${o.cycles} cycles)` : ""}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      <section aria-labelledby="coupon-redemptions" className="space-y-2">
        <h2 id="coupon-redemptions" className="text-title-3 font-semibold">
          Redemptions
        </h2>
        {detail.redemptionsTotal > detail.redemptions.length ? (
          <p className="text-body-sm text-fg-muted">
            The newest {detail.redemptions.length} of {detail.redemptionsTotal}.
          </p>
        ) : null}
        {detail.redemptions.length === 0 ? (
          <p className="text-body-sm text-fg-muted">No redemptions yet.</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Redemptions (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Clinic</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Channel</TableHead>
                  <TableHead>Applied</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.redemptions.map((r) => (
                  <TableRow key={r.id} data-redemption={r.status}>
                    <TableCell className="break-words">
                      <Link href={`/platform/tenants/${r.tenantId}`} className="text-accent underline-offset-2 hover:underline">
                        {r.clinicName}
                      </Link>
                    </TableCell>
                    <TableCell>{r.status}</TableCell>
                    <TableCell>{r.channel ?? ""}</TableCell>
                    <TableCell className="whitespace-nowrap">{r.appliedAt ? formatPlatformDate(r.appliedAt) : ""}</TableCell>
                    <TableCell>
                      {r.status === "reserved" || r.status === "applied" ? (
                        <RevokeRedemptionDialog couponId={coupon.id} redemptionId={r.id} clinicName={r.clinicName} />
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>
    </div>
  );
}
