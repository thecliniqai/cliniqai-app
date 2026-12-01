/**
 * V2-13b 13B-04 (D-13): the SaaS invoice PDF is rendered on demand from the row; the render of a fixed invoice is byte-stable and
 * pinned by its SHA-256 (a change to the layout or the figures changes the hash: review the PDF, then update GOLDEN), and the
 * golden invoice's figures read ₹1,499.00 + ₹134.91 + ₹134.91 = ₹1,768.82 (Rs. in the PDF's standard font), in words.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { amountInWords, type SaasInvoicePdf } from "@/features/subscriptions/invoice-pdf/document";
import { renderSaasInvoicePdf } from "@/features/subscriptions/invoice-pdf/render";

const GOLDEN_INVOICE: SaasInvoicePdf = {
  number: "CQ/2026-27/000001",
  doc_type: "invoice",
  credit_note_of_number: null,
  issued_at: "2026-11-24T04:35:00.000Z",
  period_start: "2026-11-24T04:30:00.000Z",
  period_end: "2026-12-24T04:30:00.000Z",
  sac: "998314",
  place_of_supply: "29",
  supplier: { legal_name: "Synthetic Supplier Pvt Ltd", gstin: "29AAACC1206D1ZC", state_code: "29" },
  buyer: { legal_name: "Synthetic Clinic Pvt Ltd", gstin: null, state_code: "29", address: "1 Synthetic Road" },
  gross_paise: 149_900,
  discount_paise: 0,
  discount_label: null,
  taxable_paise: 149_900,
  tax_rate_bp: 1800,
  cgst_paise: 13_491,
  sgst_paise: 13_491,
  igst_paise: 0,
  total_paise: 176_882,
};

/** The pinned render of GOLDEN_INVOICE (review the PDF before changing it). */
const GOLDEN_SHA256 = "8ff9e8e8c4a97a7d8f736f40584719c1933cb70a2217b672984b26944adf026c";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("SaaS invoice PDF", () => {
  it("the golden invoice adds up to the debit, and the words say so", () => {
    const i = GOLDEN_INVOICE;
    expect(i.taxable_paise + i.cgst_paise + i.sgst_paise + i.igst_paise).toBe(i.total_paise);
    expect(amountInWords(176_882)).toBe("Rupees One Thousand Seven Hundred Sixty Eight and Paise Eighty Two Only");
    expect(amountInWords(10_000_000)).toBe("Rupees One Lakh Only");
  });

  it("renders byte-stable output for the same row (no stored file needed)", async () => {
    const a = await renderSaasInvoicePdf(GOLDEN_INVOICE);
    const b = await renderSaasInvoicePdf(GOLDEN_INVOICE);
    expect(a.subarray(0, 5).toString()).toBe("%PDF-");
    expect(sha(a)).toBe(sha(b));
    expect(sha(a)).toBe(GOLDEN_SHA256);
  }, 30_000);

  it("a changed figure changes the render", async () => {
    const a = await renderSaasInvoicePdf(GOLDEN_INVOICE);
    const b = await renderSaasInvoicePdf({ ...GOLDEN_INVOICE, cgst_paise: 13_490, total_paise: 176_881 });
    expect(sha(a)).not.toBe(sha(b));
  }, 30_000);
});
