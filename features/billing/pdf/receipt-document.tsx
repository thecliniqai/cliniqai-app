import React from "react";
import { Document, Page, Text, View, StyleSheet } from "@react-pdf/renderer";
import { PDF_SANS, registerPdfFonts } from "@/lib/pdf/fonts";
import { buildReceiptContent } from "./receipt-content";

export interface ReceiptPdfPayload {
  tenant_id: string;
  invoice_id: string;
  invoice_number: string;
  receipt_number?: string;
  date: string;

  clinic: {
    name: string;
    address?: string | null;
    phone?: string | null;
    registration_number?: string | null;
    gstin?: string | null;
    logo_url?: string | null;
    /** The tenant's IANA zone (`tenants.timezone`); the printed date is the clinic date in it (V2-03 03-05). */
    timezone?: string | null;
  };

  patient: {
    full_name: string;
    age?: number | null;
    sex?: string | null;
    phone?: string | null;
    uhid?: string | null;
    address?: string | null;
  };

  doctor?: {
    name: string;
    qualifications?: string | null;
    registration_no?: string | null;
  } | null;

  items: Array<{
    id?: string;
    description: string;
    item_type: string;
    unit_price: number;
    quantity: number;
    total_price: number;
  }>;

  subtotal: number;
  discount: number;
  tax: number;
  total_amount: number;

  payments: Array<{
    id?: string;
    amount: number;
    payment_method: "cash" | "upi" | "card";
    reference_number?: string | null;
    recorded_at: string;
  }>;

  /**
   * V2-10 10-04 (D-3, D-12): money returned on this bill (refund rows, and the void row that returned what was still held), oldest first. Absent: none.
   */
  refunds?: Array<{
    id?: string;
    amount: number;
    payment_method: "cash" | "upi" | "card";
    kind: "refund" | "void";
    recorded_at: string;
  }>;

  /** Σ payments (rupees). */
  total_paid: number;
  /** Σ refunds (rupees); absent or 0 when nothing was returned. */
  total_refunded?: number;
  /** total − payments + refunds, 0 for a cancelled or void bill (the rule of private.invoice_balance, migration 000143). */
  balance_due: number;
  status: "draft" | "issued" | "paid" | "cancelled" | "void";

  /** V2-10 10-05 (P2-10): the clinic's print settings (09C `tenants.rx_paper_size`, `rx_letterhead_mode`, `letterhead_*_margin`). A4, blank paper when absent. */
  paper_size?: "A4" | "A5";
  letterhead_mode?: "blank_paper" | "preprinted_letterhead";
  letterhead_margins?: { top: number; bottom: number } | null;
}

/** The status stamp (V2-10 10-04); the words of the receipt are `receipt-content.ts`'s (10-05). */
export { receiptStamp } from "./receipt-content";

const styles = StyleSheet.create({
  page: {
    paddingTop: 36,
    paddingBottom: 36,
    paddingLeft: 36,
    paddingRight: 36,
    fontFamily: PDF_SANS,
    fontSize: 9,
    color: "#0F172A",
    backgroundColor: "#FFFFFF",
  },
  headerContainer: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    borderBottomWidth: 1.5,
    borderBottomColor: "#1769E0",
    paddingBottom: 12,
    marginBottom: 12,
  },
  clinicInfo: {
    maxWidth: 340,
  },
  clinicName: {
    fontSize: 15,
    fontWeight: 600,
    color: "#0F172A",
    marginBottom: 3,
  },
  clinicSubText: {
    fontSize: 8.5,
    color: "#475569",
    marginBottom: 2,
    lineHeight: 1.3,
  },
  receiptBadgeContainer: {
    alignItems: "flex-end",
  },
  receiptTitle: {
    fontSize: 14,
    fontWeight: 600,
    color: "#1769E0",
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: 4,
  },
  statusBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
    fontSize: 8,
    fontWeight: 600,
    textTransform: "uppercase",
  },
  statusPaid: {
    backgroundColor: "#ECFDF5",
    color: "#059669",
  },
  statusIssued: {
    backgroundColor: "#FEF3C7",
    color: "#D97706",
  },
  statusClosed: {
    backgroundColor: "#FEE2E2",
    color: "#B91C1C",
  },
  patientBox: {
    flexDirection: "row",
    justifyContent: "space-between",
    backgroundColor: "#F8FAFC",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 6,
    padding: 10,
    marginBottom: 14,
  },
  metaColumn: {
    flex: 1,
  },
  metaRow: {
    flexDirection: "row",
    marginBottom: 3,
  },
  metaLabel: {
    fontSize: 8,
    color: "#64748B",
    width: 70,
  },
  metaValue: {
    fontSize: 8.5,
    fontWeight: 600,
    color: "#1E293B",
  },
  sectionTitle: {
    fontSize: 10,
    fontWeight: 600,
    color: "#0F172A",
    marginBottom: 6,
    textTransform: "uppercase",
    letterSpacing: 0.3,
  },
  table: {
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 4,
    overflow: "hidden",
    marginBottom: 14,
  },
  tableHeader: {
    flexDirection: "row",
    backgroundColor: "#F1F5F9",
    borderBottomWidth: 1,
    borderBottomColor: "#CBD5E1",
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  tableRow: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderBottomColor: "#F1F5F9",
    paddingVertical: 5,
    paddingHorizontal: 8,
  },
  colSl: {
    width: "8%",
  },
  colDesc: {
    width: "52%",
  },
  colQty: {
    width: "12%",
    textAlign: "right",
  },
  colPrice: {
    width: "14%",
    textAlign: "right",
  },
  colTotal: {
    width: "14%",
    textAlign: "right",
  },
  tableHeaderText: {
    fontSize: 8,
    fontWeight: 600,
    color: "#475569",
    textTransform: "uppercase",
  },
  tableRowText: {
    fontSize: 8.5,
    color: "#1E293B",
  },
  totalsContainer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    marginBottom: 14,
  },
  totalsBox: {
    width: 220,
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 4,
    padding: 8,
    backgroundColor: "#FAFAFA",
  },
  totalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 4,
  },
  grandTotalRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderTopWidth: 1,
    borderTopColor: "#CBD5E1",
    paddingTop: 5,
    marginTop: 4,
  },
  totalLabel: {
    fontSize: 8.5,
    color: "#64748B",
  },
  totalValue: {
    fontSize: 8.5,
    fontWeight: 600,
    color: "#1E293B",
  },
  grandTotalLabel: {
    fontSize: 9.5,
    fontWeight: 600,
    color: "#0F172A",
  },
  grandTotalValue: {
    fontSize: 10,
    fontWeight: 600,
    color: "#1769E0",
  },
  paymentsBox: {
    backgroundColor: "#F8FAFC",
    borderWidth: 1,
    borderColor: "#E2E8F0",
    borderRadius: 4,
    padding: 8,
    marginBottom: 14,
  },
  paymentRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 3,
    borderBottomWidth: 0.5,
    borderBottomColor: "#E2E8F0",
  },
  paymentText: {
    fontSize: 8,
    color: "#334155",
  },
  paymentAmount: {
    fontSize: 8.5,
    fontWeight: 600,
    color: "#059669",
  },
  footer: {
    marginTop: "auto",
    paddingTop: 16,
    borderTopWidth: 1,
    borderTopColor: "#E2E8F0",
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-end",
  },
  footerNote: {
    fontSize: 7.5,
    color: "#94A3B8",
    maxWidth: 320,
  },
  signatureBox: {
    alignItems: "center",
    width: 140,
  },
  signatureLine: {
    borderTopWidth: 1,
    borderTopColor: "#475569",
    width: "100%",
    marginBottom: 4,
  },
  signatureText: {
    fontSize: 8,
    color: "#475569",
    textAlign: "center",
  },
});

/**
 * The receipt PDF (V2-10 10-05): the words are `buildReceiptContent`'s (the print view draws the same), in IBM Plex Sans (embedded: ₹ and the minus sign,
 * F-1), on the clinic's paper (A4 or A5) and letterhead mode (on pre-printed stationery the clinic's header is left to the paper and its margins kept clear).
 */
export const ReceiptDocument: React.FC<{ payload: ReceiptPdfPayload }> = ({ payload }) => {
  registerPdfFonts();
  const c = buildReceiptContent(payload);
  const scale = c.paper === "A5" ? 0.85 : 1;
  const fs = (n: number) => Math.round(n * scale * 10) / 10;
  const stampStyle = c.stamp === "PAID" ? styles.statusPaid : c.stamp === "BALANCE DUE" ? styles.statusIssued : styles.statusClosed;
  const toneColor = (tone?: string) =>
    tone === "danger" ? "#BE123C" : tone === "warning" ? "#B45309" : tone === "success" ? "#047857" : tone === "strong" ? "#0F172A" : "#1E293B";

  return (
    <Document title={`Receipt ${c.receiptNumber}`}>
      <Page
        size={c.paper}
        style={[styles.page, { fontSize: fs(9), paddingTop: c.margins.top, paddingBottom: c.margins.bottom, paddingLeft: c.margins.side, paddingRight: c.margins.side }]}
      >
        <View style={styles.headerContainer}>
          <View style={styles.clinicInfo}>
            {c.clinic && (
              <>
                <Text style={[styles.clinicName, { fontSize: fs(15) }]}>{c.clinic.name}</Text>
                {c.clinic.address && <Text style={styles.clinicSubText}>{c.clinic.address}</Text>}
                {c.clinic.contact && <Text style={styles.clinicSubText}>{c.clinic.contact}</Text>}
                {c.clinic.statutory && <Text style={styles.clinicSubText}>{c.clinic.statutory}</Text>}
              </>
            )}
          </View>
          <View style={styles.receiptBadgeContainer}>
            <Text style={[styles.receiptTitle, { fontSize: fs(14) }]}>{c.title}</Text>
            <Text style={[styles.statusBadge, stampStyle]}>{c.stamp}</Text>
            <View style={{ marginTop: 6, alignItems: "flex-end" }}>
              <Text style={{ fontSize: fs(8), color: "#475569" }}>{`Receipt: ${c.receiptNumber}`}</Text>
              <Text style={{ fontSize: fs(8), color: "#475569" }}>{`Date: ${c.date}`}</Text>
            </View>
          </View>
        </View>

        <View style={styles.patientBox}>
          {[c.meta.left, c.meta.right].map((column, ci) => (
            <View key={ci} style={styles.metaColumn}>
              {column.map(([label, value]) => (
                <View key={label} style={styles.metaRow}>
                  <Text style={styles.metaLabel}>{`${label}:`}</Text>
                  <Text style={styles.metaValue}>{value}</Text>
                </View>
              ))}
            </View>
          ))}
        </View>

        <Text style={styles.sectionTitle}>Charges</Text>
        <View style={styles.table}>
          <View style={styles.tableHeader}>
            <Text style={[styles.colSl, styles.tableHeaderText]}>#</Text>
            <Text style={[styles.colDesc, styles.tableHeaderText]}>Description</Text>
            <Text style={[styles.colPrice, styles.tableHeaderText]}>Rate</Text>
            <Text style={[styles.colQty, styles.tableHeaderText]}>Qty</Text>
            <Text style={[styles.colTotal, styles.tableHeaderText]}>Total</Text>
          </View>
          {c.items.map((item) => (
            <View key={item.n} style={styles.tableRow}>
              <Text style={[styles.colSl, styles.tableRowText]}>{item.n}</Text>
              <Text style={[styles.colDesc, styles.tableRowText]}>
                {item.description} <Text style={{ fontSize: fs(7), color: "#475569" }}>({item.kind})</Text>
              </Text>
              <Text style={[styles.colPrice, styles.tableRowText]}>{item.rate}</Text>
              <Text style={[styles.colQty, styles.tableRowText]}>{item.quantity}</Text>
              <Text style={[styles.colTotal, styles.tableRowText]}>{item.total}</Text>
            </View>
          ))}
        </View>

        <View style={styles.totalsContainer}>
          <View style={styles.totalsBox}>
            {c.totals.map((t) => (
              <View key={t.label} style={t.tone === "strong" ? styles.grandTotalRow : styles.totalRow}>
                <Text style={t.tone === "strong" ? styles.grandTotalLabel : styles.totalLabel}>{`${t.label}:`}</Text>
                <Text style={[t.tone === "strong" ? styles.grandTotalValue : styles.totalValue, { color: toneColor(t.tone) }]}>{t.value}</Text>
              </View>
            ))}
          </View>
        </View>

        {c.payments.length > 0 && (
          <View>
            <Text style={styles.sectionTitle}>Payment Details</Text>
            <View style={styles.paymentsBox}>
              {c.payments.map((p, i) => (
                <View key={i} style={styles.paymentRow}>
                  <Text style={styles.paymentText}>
                    <Text style={{ fontWeight: 600 }}>{p.method}</Text>
                    {p.reference ? ` (Ref: ${p.reference})` : ""} · {p.time}
                  </Text>
                  <Text style={styles.paymentAmount}>{p.amount}</Text>
                </View>
              ))}
            </View>
          </View>
        )}

        {c.refunds.length > 0 && (
          <View>
            <Text style={styles.sectionTitle}>Refund Details</Text>
            <View style={styles.paymentsBox}>
              {c.refunds.map((r, i) => (
                <View key={i} style={styles.paymentRow}>
                  <Text style={styles.paymentText}>
                    <Text style={{ fontWeight: 600 }}>{r.label}</Text> {r.method} · {r.time}
                  </Text>
                  <Text style={[styles.paymentAmount, { color: "#BE123C" }]}>{r.amount}</Text>
                </View>
              ))}
            </View>
          </View>
        )}

        <View style={styles.footer}>
          <Text style={styles.footerNote}>{c.footer}</Text>
          <View style={styles.signatureBox}>
            <View style={styles.signatureLine} />
            <Text style={styles.signatureText}>Authorised Signatory</Text>
          </View>
        </View>
      </Page>
    </Document>
  );
};
