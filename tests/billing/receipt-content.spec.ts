/**
 * V2-10 10-05 (P2-10, D-9, D-12, F-1, 09D A-12): the receipt's words, the PDF and the print view.
 * - golden text: the PDF of a synthetic bill reads back with ₹ and the U+2212 minus (the embedded IBM Plex Sans; before 10-05 the standard font drew ¹ and
 *   then "Rs."), titled Receipt, with the stamp, both payments, the refund as a negative amount, the balance, the GSTIN when set, the doctor's name as the
 *   payload carries it (the doctor directory's), and no "Tax / GST" line when the bill has no tax (D-9); with tax the line is printed;
 * - the print view (HTML) and the PDF show the same words (every line of `buildReceiptContent` is in both);
 * - the paper: A5 from the clinic's setting gives an A5 page and an A5 `@page` rule, A4 by default; pre-printed stationery drops the clinic header and keeps
 *   the clinic's margins clear.
 * No database: the payload is built here. Synthetic data only.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pdf } from "@react-pdf/renderer";
import { describe, expect, it } from "vitest";
import { ReceiptDocument, type ReceiptPdfPayload } from "@/features/billing/pdf/receipt-document";
import { buildReceiptContent } from "@/features/billing/pdf/receipt-content";
import { ReceiptView, receiptPageRule } from "@/components/billing/receipt-view";
import { pdfInvisibleGlyphs, pdfPageSizes, pdfText, pdfTextPositions, PAGE_A4, PAGE_A5 } from "../helpers/pdf-text";

function payload(over: Partial<ReceiptPdfPayload> = {}): ReceiptPdfPayload {
  return {
    tenant_id: "c1450000-0000-4000-8000-00000000000a",
    invoice_id: "c1450000-0000-4000-8000-000000003001",
    invoice_number: "INV/2026-27/00007",
    receipt_number: "REC-INV/2026-27/00007",
    date: "2026-06-10T04:30:00.000Z",
    clinic: { name: "Synthetic Receipt Clinic", address: "1 Synthetic Road", phone: "+911100000000", registration_number: "REG-1", gstin: "29ABCDE1234F1Z5", timezone: "Asia/Kolkata" },
    patient: { full_name: "Synthetic Receipt Patient", age: 40, sex: "F", phone: "+919000014601", uhid: "C1450000" },
    doctor: { name: "Synthetic Directory Doctor", qualifications: "MBBS" },
    items: [{ id: "i1", description: "OPD Consultation Fee", item_type: "consultation", unit_price: 650, quantity: 1, total_price: 650 }],
    subtotal: 650,
    discount: 0,
    tax: 0,
    total_amount: 650,
    payments: [
      { id: "p1", amount: 300, payment_method: "cash", reference_number: null, recorded_at: "2026-06-10T04:31:00.000Z" },
      { id: "p2", amount: 350, payment_method: "upi", reference_number: "UTR123", recorded_at: "2026-06-10T05:00:00.000Z" },
    ],
    refunds: [{ id: "r1", amount: 100, payment_method: "cash", kind: "refund", recorded_at: "2026-06-10T06:00:00.000Z" }],
    total_paid: 650,
    total_refunded: 100,
    balance_due: 100,
    status: "issued",
    ...over,
  };
}

async function render(p: ReceiptPdfPayload): Promise<Buffer> {
  const stream = await pdf(React.createElement(ReceiptDocument, { payload: p }) as never).toBuffer();
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** The visible text of the print view's markup. */
function htmlText(p: ReceiptPdfPayload): string {
  const html = renderToStaticMarkup(React.createElement(ReceiptView, { content: buildReceiptContent(p), print: true }));
  return html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");
}

describe("receipt PDF is not blank (CLQ-26)", () => {
  it("draws the clinic name, patient name, amount and receipt number in an embedded font whose every glyph has an outline", async () => {
    const buffer = await render(payload());
    const text = pdfText(buffer);
    expect(text).toContain("Synthetic Receipt Clinic");
    expect(text).toContain("Synthetic Receipt Patient");
    expect(text).toContain("₹650");
    expect(text).toContain("REC-INV/2026-27/00007");
    // The text layer alone was right while the page was blank: the embedded subset font (from the WOFF2 files) had no outlines.
    expect(pdfInvisibleGlyphs(buffer)).toEqual([]);
  });
});

describe("receipt PDF (golden text)", () => {
  it("prints ₹ and the minus sign, the title, the stamp, both payments, the refund, the balance, the GSTIN, the directory's doctor name; no Tax / GST at 0", async () => {
    const text = pdfText(await render(payload()));
    expect(text).toContain("Receipt");
    expect(text).toContain("BALANCE DUE");
    expect(text).toContain("₹650");
    expect(text).toContain("₹300");
    expect(text).toContain("₹350");
    expect(text).toContain("−₹100");
    expect(text).toContain("Balance Due:");
    expect(text).toContain("GSTIN: 29ABCDE1234F1Z5");
    expect(text).toContain("Dr. Synthetic Directory Doctor (MBBS)");
    expect(text).toContain("UTR123");
    expect(text).toContain("INV/2026-27/00007");
    expect(text).not.toContain("Tax / GST");
    expect(text).not.toContain("Rs.");
    expect(text).not.toContain("¹");
    expect(text).not.toContain("�");
  });

  it("prints Tax / GST when the bill has tax, PAID with a ₹0 balance, and VOID for a void bill; no GSTIN line when none is set", async () => {
    const taxed = pdfText(await render(payload({ subtotal: 600, tax: 50, total_amount: 650, refunds: [], total_refunded: 0, balance_due: 0, status: "paid" })));
    expect(taxed).toContain("Tax / GST:");
    expect(taxed).toContain("₹50");
    expect(taxed).toContain("PAID");
    expect(taxed).toContain("₹0");
    const voided = pdfText(await render(payload({ status: "void", balance_due: 0, clinic: { ...payload().clinic, gstin: null } })));
    expect(voided).toContain("VOID");
    expect(voided).not.toContain("GSTIN");
  });

  it("the print view and the PDF show the same words", async () => {
    const p = payload();
    const c = buildReceiptContent(p);
    const pdfWords = pdfText(await render(p)).replace(/\s+/g, " ");
    const html = htmlText(p);
    const words = [
      c.title,
      c.stamp,
      c.receiptNumber,
      c.date,
      c.clinic!.name,
      c.clinic!.statutory!,
      ...[...c.meta.left, ...c.meta.right].flat(),
      ...c.items.flatMap((i) => [i.description, i.rate, i.total]),
      ...c.totals.flatMap((t) => [t.label, t.value]),
      ...c.payments.flatMap((x) => [x.method, x.time, x.amount]),
      ...c.refunds.flatMap((x) => [x.label, x.time, x.amount]),
    ];
    for (const word of words) {
      expect(pdfWords, `PDF: ${word}`).toContain(word);
      expect(html, `print view: ${word}`).toContain(word);
    }
  });
});

describe("receipt paper and letterhead (the clinic's 09C print settings)", () => {
  it("A4 by default, A5 from the setting: the PDF page and the print view's @page rule agree", async () => {
    expect(pdfPageSizes(await render(payload()))[0]).toEqual(PAGE_A4);
    const a5 = payload({ paper_size: "A5" });
    expect(pdfPageSizes(await render(a5))[0]).toEqual(PAGE_A5);
    expect(receiptPageRule(buildReceiptContent(a5))).toMatch(/^@page \{ size: A5 portrait; margin: /);
    expect(receiptPageRule(buildReceiptContent(payload()))).toMatch(/^@page \{ size: A4 portrait; margin: /);
  });

  it("on pre-printed stationery the clinic header is not printed and nothing is drawn inside the clinic's top margin", async () => {
    const pre = payload({ letterhead_mode: "preprinted_letterhead", letterhead_margins: { top: 150, bottom: 80 } });
    const buffer = await render(pre);
    const text = pdfText(buffer);
    expect(text).not.toContain("Synthetic Receipt Clinic\n");
    expect(text).not.toContain("Synthetic Road");
    expect(Math.min(...pdfTextPositions(buffer).map((t) => t.yFromTop))).toBeGreaterThanOrEqual(150);
    expect(receiptPageRule(buildReceiptContent(pre))).toContain("margin: 150pt 36pt 80pt 36pt");
    expect(htmlText(pre)).not.toContain("Synthetic Road");
  });
});
