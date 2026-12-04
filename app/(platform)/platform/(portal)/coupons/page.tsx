import Link from "next/link";
import { requirePlatformPortal } from "@/features/platform/guard";
import { couponList } from "@/features/platform/coupon-queries";
import { CreateCouponForm } from "@/features/platform/coupon-forms";
import { formatPlatformDate } from "@/features/platform/format";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

/**
 * V2-13c 13C-05 (SUB-COUPON-06; SUB §14.3): the coupon campaigns (`platform.coupon_list`, counts only, never a code) and the
 * "New campaign" form. Percent and amount campaigns start paused until their provider offers are registered (13b-ii).
 */
export default async function PlatformCouponsPage() {
  await requirePlatformPortal();
  const coupons = await couponList();
  return (
    <div className="space-y-6" data-platform-coupons>
      <h1 className="text-title-1 font-semibold">Coupons</h1>
      {coupons.length === 0 ? (
        <p className="text-body-sm text-fg-muted">No campaigns yet.</p>
      ) : (
        <TableContainer tabIndex={0} role="region" aria-label="Coupon campaigns (scrolls sideways on small screens)">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Campaign</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Redeem by</TableHead>
                <TableHead className="text-right">Codes</TableHead>
                <TableHead className="text-right">Redemptions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {coupons.map((c) => (
                <TableRow key={c.id} data-coupon-row={c.id}>
                  <TableCell className="break-words">
                    <Link href={`/platform/coupons/${c.id}`} className="text-accent underline-offset-2 hover:underline">
                      {c.name}
                    </Link>
                  </TableCell>
                  <TableCell>{c.kind}</TableCell>
                  <TableCell>
                    <Badge color={c.status === "active" ? "success" : "gray"}>{c.status}</Badge>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">{c.validTo ? formatPlatformDate(c.validTo) : ""}</TableCell>
                  <TableCell className="text-right tabular-nums">{c.codes}</TableCell>
                  <TableCell className="text-right tabular-nums">{c.redemptions}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
      <CreateCouponForm />
    </div>
  );
}
