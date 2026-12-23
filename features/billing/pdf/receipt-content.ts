import { clinicDateText, clockOf, resolveTimeZone, ymdLabel, ymdOf } from "@/lib/datetime";
import { formatClinicTime } from "@/lib/datetime/format";
import { formatINR, toPaise } from "@/lib/money";
import { effectiveMargins, PAPER } from "@/features/prescriptions/pdf/layout";
import type { ReceiptPdfPayload } from "./receipt-document";
import { formatDoctorName } from "@/lib/doctor-name";

/**
 * The words of a receipt (V2-10 10-05, P2-10, D-9, D-12), built once from the payload and drawn by both the PDF (`receipt-document.tsx`) and the print view
 * (`components/billing/receipt-print-view.tsx`), so "Print" on a screen and the PDF that is downloaded or shared say the same thing. Pure and isomorphic.
 *
 * - Money through `formatINR` (₹, en-IN grouping, U+2212 minus); the PDF embeds a font that has both glyphs (F-1).
 * - Titled "Receipt"; the status stamp VOID / CANCELLED / PAID / BALANCE DUE; refunds as negative amounts; the balance.
 * - "Tax / GST" only when the bill has tax (patient bills carry none, D-9); the clinic's GSTIN only when one is set.
 * - The doctor's name as the doctor directory holds it (the payload's, never a signed-in user's token metadata: 09D A-12).
 * - Times in the clinic's zone (never the process's or the browser's).
 * - The paper (A4 or A5) and the letterhead mode are the clinic's prescription print settings (09C): on pre-printed stationery the clinic's own header is
 *   not printed and the clinic's top and bottom margins are kept clear.
 */
export type ReceiptStamp = "VOID" | "CANCELLED" | "PAID" | "BALANCE DUE";

export interface ReceiptContent {
  title: "Receipt";
  stamp: ReceiptStamp;
  paper: "A4" | "A5";
  preprinted: boolean;
  /** Points: the page margins (blank paper: the design margins; pre-printed: the clinic's stationery margins at top and bottom). */
  margins: { top: number; bottom: number; side: number };
  /** Null on pre-printed paper (the stationery carries it). */
  clinic: { name: string; address: string | null; contact: string | null; statutory: string | null } | null;
  receiptNumber: string;
  date: string;
  meta: { left: Array<[string, string]>; right: Array<[string, string]> };
  items: Array<{ n: number; description: string; kind: string; rate: string; quantity: string; total: string }>;
  totals: Array<{ label: string; value: string; tone?: "danger" | "warning" | "success" | "strong" }>;
  payments: Array<{ method: string; reference: string | null; time: string; amount: string }>;
  refunds: Array<{ label: string; method: string; time: string; amount: string }>;
  footer: string;
}

/** The status stamp of a receipt (V2-10 10-04): a closed bill says so; otherwise paid or a balance due. */
export function receiptStamp(payload: Pick<ReceiptPdfPayload, "status" | "balance_due">): ReceiptStamp {
  if (payload.status === "void") return "VOID";
  if (payload.status === "cancelled") return "CANCELLED";
  return payload.status === "paid" || payload.balance_due <= 0 ? "PAID" : "BALANCE DUE";
}

const METHOD: Record<string, string> = { cash: "Cash", upi: "UPI", card: "Card" };

function timeText(at: string, tz: string): string {
  const { hour, minute } = clockOf(at, tz);
  return `${clinicDateText(at, tz)}, ${formatClinicTime(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`)}`;
}

export function buildReceiptContent(payload: ReceiptPdfPayload): ReceiptContent {
  const tz = resolveTimeZone(payload.clinic.timezone);
  const paper = payload.paper_size === "A5" ? "A5" : "A4";
  const preprinted = payload.letterhead_mode === "preprinted_letterhead";
  const { scale } = PAPER[paper];
  const side = Math.round(36 * scale * 100) / 100;
  const margins = preprinted
    ? { ...effectiveMargins({ paper_size: paper, letterhead_margins: payload.letterhead_margins ?? null }), side }
    : { top: side, bottom: side, side };

  const contact = payload.clinic.phone ? `Tel: ${payload.clinic.phone}` : null;
  const statutory = [
    payload.clinic.registration_number ? `Reg: ${payload.clinic.registration_number}` : null,
    payload.clinic.gstin ? `GSTIN: ${payload.clinic.gstin}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const ageSex = [payload.patient.age ? `${payload.patient.age} Y` : null, payload.patient.sex].filter(Boolean).join(" / ") || "—";
  const left: Array<[string, string]> = [
    ["Patient", payload.patient.full_name],
    ["Age / Sex", ageSex],
    ["Phone", payload.patient.phone || "—"],
  ];
  const right: Array<[string, string]> = [["Invoice No", payload.invoice_number]];
  if (payload.patient.uhid) right.push(["UHID", payload.patient.uhid]);
  if (payload.doctor?.name) {
    const name = formatDoctorName(payload.doctor.name);
    right.push(["Doctor", payload.doctor.qualifications ? `${name} (${payload.doctor.qualifications})` : name]);
  }

  const refundedTotal = payload.total_refunded ?? 0;
  const totals: ReceiptContent["totals"] = [{ label: "Subtotal", value: formatINR(toPaise(payload.subtotal)) }];
  if (payload.discount > 0) totals.push({ label: "Discount", value: formatINR(-toPaise(payload.discount)), tone: "danger" });
  if (payload.tax > 0) totals.push({ label: "Tax / GST", value: formatINR(toPaise(payload.tax)) });
  totals.push({ label: "Total Amount", value: formatINR(toPaise(payload.total_amount)), tone: "strong" });
  totals.push({ label: "Total Paid", value: formatINR(toPaise(payload.total_paid)), tone: "success" });
  if (refundedTotal > 0) totals.push({ label: "Refunded", value: formatINR(-toPaise(refundedTotal)), tone: "danger" });
  totals.push({ label: "Balance Due", value: formatINR(toPaise(payload.balance_due)), tone: payload.balance_due > 0 ? "warning" : undefined });

  return {
    title: "Receipt",
    stamp: receiptStamp(payload),
    paper,
    preprinted,
    margins,
    clinic: preprinted
      ? null
      : { name: payload.clinic.name, address: payload.clinic.address ?? null, contact, statutory: statutory || null },
    receiptNumber: payload.receipt_number || payload.invoice_number,
    date: ymdLabel(ymdOf(payload.date, tz)),
    meta: { left, right },
    items: payload.items.map((it, i) => ({
      n: i + 1,
      description: it.description,
      kind: it.item_type.toUpperCase(),
      rate: formatINR(toPaise(it.unit_price)),
      quantity: String(it.quantity),
      total: formatINR(toPaise(it.total_price)),
    })),
    totals,
    payments: payload.payments.map((p) => ({
      method: METHOD[p.payment_method] ?? p.payment_method,
      reference: p.reference_number ?? null,
      time: timeText(p.recorded_at, tz),
      amount: formatINR(toPaise(p.amount)),
    })),
    refunds: (payload.refunds ?? []).map((r) => ({
      label: r.kind === "void" ? "Void refund" : "Refund",
      method: METHOD[r.payment_method] ?? r.payment_method,
      time: timeText(r.recorded_at, tz),
      amount: formatINR(-toPaise(r.amount)),
    })),
    footer: `Thank you for choosing ${payload.clinic.name}. This is a computer-generated receipt and needs no signature or seal.`,
  };
}
