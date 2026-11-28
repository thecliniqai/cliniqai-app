import type { ReceiptPdfPayload } from "./receipt-document";

/**
 * The refunds a receipt lists (V2-10 10-04, D-12: the receipt is rendered from the rows and shows refunds), read on the given client in the tenant (RLS
 * applies on a user client: `invoice_refunds_select`, migration 000143). Amounts, method, kind and time only: the reason code is not printed.
 */
export async function receiptRefunds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  tenantId: string,
  invoiceId: string,
): Promise<NonNullable<ReceiptPdfPayload["refunds"]>> {
  const { data, error } = await db
    .from("invoice_refunds")
    .select("id, amount, payment_method, kind, recorded_at")
    .eq("tenant_id", tenantId)
    .eq("invoice_id", invoiceId)
    .order("recorded_at", { ascending: true });
  if (error) throw new Error("receipt refunds could not be read");
  return ((data ?? []) as Array<{ id: string; amount: number | string; payment_method: "cash" | "upi" | "card"; kind: "refund" | "void"; recorded_at: string }>).map(
    (r) => ({ id: r.id, amount: Number(r.amount), payment_method: r.payment_method, kind: r.kind, recorded_at: r.recorded_at }),
  );
}
