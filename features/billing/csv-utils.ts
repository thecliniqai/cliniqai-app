import type { CollectionReportData } from "./reports-actions";
import { KIND_LABEL, METHOD_LABEL, movementTimeText, type CollectionsPage } from "./collections-schema";

/**
 * Formats report data into CSV format for accounting and tax reconciliation.
 * Safe for client-side and server-side execution.
 */
export function formatCollectionReportCsv(data: CollectionReportData): string {
  const headers = [
    "Date & Time",
    "Invoice #",
    "Patient Name",
    "Phone",
    "Payment Method",
    "Amount (INR)",
    "Reference / UTR",
    "Status",
  ];

  const rows = data.payments.map((p) => [
    `"${new Date(p.recorded_at).toLocaleString()}"`,
    `"${p.invoice_number}"`,
    `"${p.patient_name.replace(/"/g, '""')}"`,
    `"${p.patient_phone || ""}"`,
    `"${p.payment_method.toUpperCase()}"`,
    p.amount.toFixed(2),
    `"${p.reference_number || ""}"`,
    `"${p.invoice_status.toUpperCase()}"`,
  ]);

  const summaryRows = [
    [],
    ["SUMMARY BREAKDOWN"],
    ["Date Range", `"${data.dateRange.start} to ${data.dateRange.end}"`],
    ["Total Cash Received", data.summary.cashTotal.toFixed(2)],
    ["Total UPI Received", data.summary.upiTotal.toFixed(2)],
    ["Total Card Received", data.summary.cardTotal.toFixed(2)],
    ["Total Collections", data.summary.totalCollection.toFixed(2)],
    ["Outstanding Receivables", data.summary.outstandingReceivables.toFixed(2)],
  ];

  return [
    headers.join(","),
    ...rows.map((r) => r.join(",")),
    ...summaryRows.map((r) => r.join(",")),
  ].join("\n");
}

/**
 * A CSV cell: quoted, inner quotes doubled, and a value that a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, tab, CR at the start) prefixed with
 * an apostrophe (CSV injection). Numbers are written by the caller as plain text and never start with those characters except a minus sign, which is
 * written unquoted by `amountCell`.
 */
function textCell(value: string | null | undefined): string {
  const text = value ?? "";
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Rupees from paise, two decimals, a plain ASCII minus (spreadsheets read it as a number). */
function amountCell(paise: number): string {
  const sign = paise < 0 ? "-" : "";
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * The collections register's CSV (V2-10 10-05): every row of the current filter (the server reads them page by page through the same database function),
 * refunds as negative amounts, then the totals of the filter. Clinic-local times. Built on the server only (the route answers `private, no-store`).
 */
export function formatCollectionsCsv(page: CollectionsPage, timeZone: string, truncated = false): string {
  const header = ["Date & Time", "Kind", "Invoice #", "Patient", "Doctor", "Method", "Reference / UTR", "Amount (INR)", "Invoice Status"];
  const rows = page.rows.map((r) => [
    textCell(movementTimeText(r.at, timeZone)),
    textCell(KIND_LABEL[r.kind]),
    textCell(r.invoiceNumber),
    textCell(r.patientName),
    textCell(r.doctorName),
    textCell(METHOD_LABEL[r.method]),
    textCell(r.reference),
    amountCell(r.amountPaise),
    textCell(r.invoiceStatus.toUpperCase()),
  ]);
  const t = page.totals;
  const summary: string[][] = [
    [],
    [textCell("SUMMARY")],
    [textCell("Date Range"), textCell(`${page.range.from} to ${page.range.to}`)],
    [textCell("Collected"), amountCell(t.collectedPaise)],
    [textCell("Refunded"), amountCell(-t.refundedPaise)],
    [textCell("Net"), amountCell(t.netPaise)],
    ...(["cash", "upi", "card"] as const).map((m) => [textCell(`Net ${METHOD_LABEL[m]}`), amountCell(t.byMethod[m].netPaise)]),
  ];
  if (truncated) summary.push([textCell("Only the first rows are listed. Choose a shorter range for the rest.")]);
  return [header.map(textCell).join(","), ...rows.map((r) => r.join(",")), ...summary.map((r) => r.join(","))].join("\n");
}
