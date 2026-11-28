import "server-only";

import { assertPerm } from "@/lib/permissions";
import type { ServiceContext } from "@/lib/auth/context";
import { clientErrorMessage } from "@/lib/errors/client-message";
import { isYmd } from "@/lib/datetime";
import { fromPaise } from "@/lib/money";
import type { Versions } from "@/lib/live/domains";
import { readCollections } from "./collections-service";

// Collection report use-case. Tenant comes only from `ctx` (ADR-0005 D1); requires billing:view as before.

export interface CollectionReportPaymentItem {
  id: string;
  /** V2-10 10-05: refunds are listed too, with a negative amount. */
  kind: "payment" | "refund" | "void";
  amount: number;
  payment_method: "cash" | "upi" | "card";
  reference_number: string | null;
  notes: string | null;
  recorded_at: string;
  invoice_id: string;
  invoice_number: string;
  invoice_status: string;
  patient_name: string;
  patient_phone: string | null;
  doctor_name: string | null;
}

export interface CollectionReportData {
  dateRange: { start: string; end: string };
  summary: {
    totalCollection: number;
    cashTotal: number;
    upiTotal: number;
    cardTotal: number;
    paymentsCount: number;
    invoicesCount: number;
    averageInvoiceValue: number;
    outstandingReceivables: number;
  };
  payments: CollectionReportPaymentItem[];
  /** The clinic versions of the same statement (the changed-elsewhere basis), or null. */
  versions?: Versions | null;
}

export type GetCollectionReportResult =
  | { success: true; data: CollectionReportData }
  | { success: false; error: string };

/**
 * The daily summary of /billing/reports (V2-10 10-05: read through the collections register's one database read, `public.billing_collections`, so the
 * summary, the register and its CSV agree). Payments and refunds of the range (refunds negative), the totals net of refunds by method, and the bills
 * created in the range (count, average, outstanding balance). At most 1,000 rows are listed; the totals are always of the whole range. `billing:view`.
 */
export async function getDailyCollectionReport(
  ctx: ServiceContext,
  startDateStr: string,
  endDateStr: string
): Promise<GetCollectionReportResult> {
  try {
    assertPerm(ctx.role, "billing:view");
    // Two empty dates: the clinic's today (the database reads it in the clinic's zone; the page needs no zone read of its own).
    const today = startDateStr === "" && endDateStr === "";
    if (!today && (!isYmd(startDateStr) || !isYmd(endDateStr))) {
      return { success: false, error: "Please choose a valid date range." };
    }
    const read = await readCollections(ctx, today ? { limit: 1000, summary: true } : { from: startDateStr, to: endDateStr, limit: 1000, summary: true });
    if (!read.ok) return { success: false, error: read.error.message };
    const page = read.value;
    const rupees = (paise: number) => fromPaise(paise);
    const payments: CollectionReportPaymentItem[] = page.rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      amount: rupees(r.amountPaise),
      payment_method: r.method,
      reference_number: r.reference,
      notes: null,
      recorded_at: r.at,
      invoice_id: r.invoiceId,
      invoice_number: r.invoiceNumber,
      invoice_status: r.invoiceStatus,
      patient_name: r.patientName,
      patient_phone: null,
      doctor_name: r.doctorName,
    }));
    const t = page.totals;
    const bills = page.invoices ?? { count: 0, billedPaise: 0, outstandingPaise: 0 };
    const invoicesCount = bills.count;
    return {
      success: true,
      data: {
        dateRange: { start: page.range.from, end: page.range.to },
        summary: {
          totalCollection: rupees(t.netPaise),
          cashTotal: rupees(t.byMethod.cash.netPaise),
          upiTotal: rupees(t.byMethod.upi.netPaise),
          cardTotal: rupees(t.byMethod.card.netPaise),
          paymentsCount: t.count,
          invoicesCount,
          averageInvoiceValue: invoicesCount > 0 ? rupees(Math.round(bills.billedPaise / invoicesCount)) : 0,
          outstandingReceivables: rupees(bills.outstandingPaise),
        },
        payments,
        versions: page.versions,
      },
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: clientErrorMessage(err, "Failed to load collection report.", "billing.collection_report.failed"),
    };
  }
}
