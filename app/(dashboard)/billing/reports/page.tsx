import React from "react";
import { Metadata } from "next";
import { redirect } from "next/navigation";
import { requirePermission } from "@/lib/permissions/guards";
import { getDailyCollectionReport } from "@/features/billing/reports-actions";
import { CollectionReportsView } from "@/components/billing/collection-reports-view";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { ChangedElsewhere } from "@/components/shell/changed-elsewhere";

export const metadata: Metadata = {
  title: "Billing & Financial Reports",
  description: "Daily collection register, payment breakdown, and financial reports.",
};

async function BillingReportsPage() {
  let session;
  try {
    session = await requirePermission("billing:view");
  } catch (err) {
    // 05-10b: a clinic that is not `full` goes to its locked/onboarding page.
    await redirectIfTenantLocked(err);
    redirect("/today");
  }

  // V2-10 10-05: one read (public.billing_collections): the clinic's today (two empty dates: the database reads the clinic's zone), the rows, the totals
  // and the clinic versions of the same statement, the exact basis of the changed-elsewhere notice (R-9, R-18).
  void session;
  const reportResult = await getDailyCollectionReport("", "");
  const basis = reportResult.success ? reportResult.data.versions : null;
  const todayStr = reportResult.success ? reportResult.data.dateRange.start : "";

  const initialData = reportResult.success
    ? reportResult.data
    : {
        dateRange: { start: todayStr, end: todayStr },
        summary: {
          totalCollection: 0,
          cashTotal: 0,
          upiTotal: 0,
          cardTotal: 0,
          paymentsCount: 0,
          invoicesCount: 0,
          averageInvoiceValue: 0,
          outstandingReceivables: 0,
        },
        payments: [],
        listing: { listed: 0, total: 0, truncated: false },
      };

  return (
    // 06-09e (design review L11): the shell's <main> already pads the page (16 / 24 / 32 px); a second padding here
    // started the content 32 px in on phones.
    <div className="max-w-7xl mx-auto space-y-4">
      <ChangedElsewhere domains={["billing"]} basis={basis ?? undefined} />
      <CollectionReportsView initialData={initialData} />
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(BillingReportsPage);
