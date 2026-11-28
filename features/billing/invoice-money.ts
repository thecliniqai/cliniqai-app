import { fromPaise, toPaise } from "@/lib/money";

/**
 * An invoice's money from its rows (V2-10 10-04, D-2), for the TypeScript paths that read the rows themselves (the checkout drawer's bill, the receipt PDF):
 * the same rule as `private.invoice_balance` (migration 000143), the one SQL expression every database read and command uses: balance = total − payments +
 * refunds, never below 0, and 0 for a cancelled or void bill. Computed in integer paise (D-1). `tests/billing/cancel-void-refund-db.spec.ts` checks this
 * twin against the SQL function on the same rows. 10-05 moves the receipt onto a database read.
 */
export interface InvoiceMoney {
  /** Σ payments (rupees). */
  paidTotal: number;
  /** Σ refunds (rupees). */
  refundedTotal: number;
  /** Payments − refunds: what the clinic holds (rupees). */
  netPaid: number;
  balanceDue: number;
}

export function invoiceMoney(
  totalAmount: number | string,
  payments: ReadonlyArray<{ amount: number | string }>,
  refunds: ReadonlyArray<{ amount: number | string }>,
  status: string,
): InvoiceMoney {
  const paid = payments.reduce((sum, p) => sum + toPaise(Number(p.amount)), 0);
  const refunded = refunds.reduce((sum, r) => sum + toPaise(Number(r.amount)), 0);
  const total = toPaise(Number(totalAmount));
  const closed = status === "cancelled" || status === "void";
  return {
    paidTotal: fromPaise(paid),
    refundedTotal: fromPaise(refunded),
    netPaid: fromPaise(paid - refunded),
    balanceDue: closed ? 0 : fromPaise(Math.max(0, total - paid + refunded)),
  };
}
