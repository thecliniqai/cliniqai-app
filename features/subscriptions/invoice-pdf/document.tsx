import React from "react";
import { Document, Page, StyleSheet, Text, View } from "@react-pdf/renderer";
import { formatINRAscii } from "@/lib/money/format";
import { gstStateName } from "@/lib/billing/gstin";

/**
 * V2-13b 13B-04 (SUB-05, D-13): the SaaS tax invoice / credit note, rendered on demand from the immutable invoice row. Labels
 * "Tax invoice" (or "Credit note"), supplier GSTIN, buyer GSTIN when present, SAC, place of supply, CGST + SGST or IGST, total in
 * words. Standard PDF fonts have no ₹ glyph: amounts are "Rs." (formatINRAscii), as the clinic receipt.
 */

export interface SaasInvoicePdf {
  number: string;
  doc_type: "invoice" | "credit_note";
  credit_note_of_number: string | null;
  issued_at: string;
  period_start: string | null;
  period_end: string | null;
  sac: string;
  place_of_supply: string;
  supplier: { legal_name?: string | null; gstin?: string | null; state_code?: string | null };
  buyer: { legal_name?: string | null; gstin?: string | null; state_code?: string | null; address?: string | null };
  gross_paise: number;
  discount_paise: number;
  discount_label: string | null;
  taxable_paise: number;
  tax_rate_bp: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  total_paise: number;
}

const styles = StyleSheet.create({
  page: { padding: 36, fontSize: 10, fontFamily: "Helvetica" },
  title: { fontSize: 16, fontFamily: "Helvetica-Bold", marginBottom: 8 },
  row: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 3 },
  block: { marginBottom: 12 },
  label: { fontFamily: "Helvetica-Bold" },
  total: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 4, borderTopWidth: 1, marginTop: 4 },
});

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen",
  "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function below1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${ONES[h]} Hundred`);
  if (r) parts.push(r < 20 ? ONES[r]! : `${TENS[Math.floor(r / 10)]}${r % 10 ? ` ${ONES[r % 10]}` : ""}`);
  return parts.join(" ");
}

/** Indian-system words: 176882 paise → "Rupees One Thousand Seven Hundred Sixty Eight and Paise Eighty Two Only". */
export function amountInWords(paise: number): string {
  const rupees = Math.floor(paise / 100);
  const p = paise % 100;
  const groups: Array<[number, string]> = [
    [Math.floor(rupees / 10_000_000), "Crore"],
    [Math.floor((rupees % 10_000_000) / 100_000), "Lakh"],
    [Math.floor((rupees % 100_000) / 1000), "Thousand"],
    [rupees % 1000, ""],
  ];
  const words = groups
    .filter(([n]) => n > 0)
    .map(([n, unit]) => `${below1000(n)}${unit ? ` ${unit}` : ""}`)
    .join(" ");
  return `Rupees ${words || "Zero"}${p ? ` and Paise ${below1000(p)}` : ""} Only`;
}

function istDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" });
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text>{label}</Text>
      <Text>{value}</Text>
    </View>
  );
}

export function SaasInvoiceDocument({ invoice }: { invoice: SaasInvoicePdf }) {
  const credit = invoice.doc_type === "credit_note";
  const halfRate = `${invoice.tax_rate_bp / 200}%`;
  const fullRate = `${invoice.tax_rate_bp / 100}%`;
  return (
    <Document title={`${credit ? "Credit note" : "Tax invoice"} ${invoice.number}`} creator="ClinicOS" producer="ClinicOS" creationDate={new Date(invoice.issued_at)}>
      <Page size="A4" style={styles.page}>
        <Text style={styles.title}>{credit ? "Credit note" : "Tax invoice"}</Text>
        <View style={styles.block}>
          <Line label="Number" value={invoice.number} />
          <Line label="Date" value={istDate(invoice.issued_at)} />
          {credit && invoice.credit_note_of_number ? <Line label="Against invoice" value={invoice.credit_note_of_number} /> : null}
        </View>
        <View style={styles.block}>
          <Text style={styles.label}>Supplier</Text>
          <Text>{invoice.supplier.legal_name ?? "ClinicOS"}</Text>
          <Text>GSTIN: {invoice.supplier.gstin ?? "Not registered"}</Text>
          <Text>State: {gstStateName(invoice.supplier.state_code) ?? "-"}</Text>
        </View>
        <View style={styles.block}>
          <Text style={styles.label}>Billed to</Text>
          <Text>{invoice.buyer.legal_name ?? ""}</Text>
          {invoice.buyer.gstin ? <Text>GSTIN: {invoice.buyer.gstin}</Text> : null}
          {invoice.buyer.address ? <Text>{invoice.buyer.address}</Text> : null}
          <Text>Place of supply: {gstStateName(invoice.place_of_supply) ?? invoice.place_of_supply} ({invoice.place_of_supply})</Text>
        </View>
        <View style={styles.block}>
          <Line
            label={`${credit ? "Refund: " : ""}ClinicOS Standard plan, monthly (SAC ${invoice.sac})`}
            value={formatINRAscii(invoice.gross_paise)}
          />
          {invoice.period_start && invoice.period_end ? (
            <Text>
              Period: {istDate(invoice.period_start)} to {istDate(invoice.period_end)}
            </Text>
          ) : null}
          {invoice.discount_paise > 0 ? (
            <Line label={`Discount${invoice.discount_label ? ` (${invoice.discount_label})` : ""}`} value={`-${formatINRAscii(invoice.discount_paise)}`} />
          ) : null}
          <Line label="Taxable value" value={formatINRAscii(invoice.taxable_paise)} />
          {invoice.igst_paise > 0 || (invoice.cgst_paise === 0 && invoice.sgst_paise === 0 && invoice.tax_rate_bp > 0) ? (
            <Line label={`IGST ${fullRate}`} value={formatINRAscii(invoice.igst_paise)} />
          ) : (
            <>
              <Line label={`CGST ${halfRate}`} value={formatINRAscii(invoice.cgst_paise)} />
              <Line label={`SGST ${halfRate}`} value={formatINRAscii(invoice.sgst_paise)} />
            </>
          )}
          <View style={styles.total}>
            <Text style={styles.label}>Total</Text>
            <Text style={styles.label}>{formatINRAscii(invoice.total_paise)}</Text>
          </View>
          <Text>{amountInWords(invoice.total_paise)}</Text>
        </View>
        <Text>This is a computer-generated document.</Text>
      </Page>
    </Document>
  );
}
