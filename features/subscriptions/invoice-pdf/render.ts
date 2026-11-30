import "server-only";

import React from "react";
import { pdf } from "@react-pdf/renderer";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SaasInvoiceDocument, type SaasInvoicePdf } from "./document";

/** V2-13b 13B-04 (D-13): the SaaS invoice PDF, rendered on demand from the row (no stored file). */
export async function renderSaasInvoicePdf(invoice: SaasInvoicePdf): Promise<Buffer> {
  const element = React.createElement(SaasInvoiceDocument, { invoice }) as unknown as Parameters<typeof pdf>[0];
  const stream = await pdf(element).toBuffer();
  const chunks: Buffer[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array | string>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** The invoice row under RLS (owner/admin of the session's active clinic); null when absent or not visible. */
export async function readSaasInvoice(db: Pick<SupabaseClient, "from">, id: string): Promise<SaasInvoicePdf | null> {
  const { data, error } = await db
    .from("saas_invoices")
    .select(
      "number, doc_type, credit_note_of, issued_at, period_start, period_end, sac, place_of_supply, supplier, buyer, gross_paise, discount_paise, discount_label, taxable_paise, tax_rate_bp, cgst_paise, sgst_paise, igst_paise, total_paise",
    )
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as Record<string, unknown>;
  let original: string | null = null;
  if (typeof row.credit_note_of === "string") {
    const { data: o } = await db.from("saas_invoices").select("number").eq("id", row.credit_note_of).maybeSingle();
    original = (o as { number?: string } | null)?.number ?? null;
  }
  const n = (v: unknown) => Number(v ?? 0);
  return {
    number: String(row.number),
    doc_type: row.doc_type === "credit_note" ? "credit_note" : "invoice",
    credit_note_of_number: original,
    issued_at: String(row.issued_at),
    period_start: (row.period_start as string | null) ?? null,
    period_end: (row.period_end as string | null) ?? null,
    sac: String(row.sac),
    place_of_supply: String(row.place_of_supply),
    supplier: (row.supplier ?? {}) as SaasInvoicePdf["supplier"],
    buyer: (row.buyer ?? {}) as SaasInvoicePdf["buyer"],
    gross_paise: n(row.gross_paise),
    discount_paise: n(row.discount_paise),
    discount_label: (row.discount_label as string | null) ?? null,
    taxable_paise: n(row.taxable_paise),
    tax_rate_bp: n(row.tax_rate_bp),
    cgst_paise: n(row.cgst_paise),
    sgst_paise: n(row.sgst_paise),
    igst_paise: n(row.igst_paise),
    total_paise: n(row.total_paise),
  };
}
