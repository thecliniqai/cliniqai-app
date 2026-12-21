import { FileText } from "lucide-react";
import { formatINR } from "@/lib/money/format";

/** V2-13b 13B-04/05: the clinic's GST invoices and credit notes, each a PDF rendered on demand (owner/admin, any access level). */

export interface InvoiceRow {
  id: string;
  number: string;
  doc_type: "invoice" | "credit_note";
  issued_at: string;
  total_paise: number;
}

function istDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

export function InvoiceList({ invoices }: { invoices: InvoiceRow[] }) {
  return (
    <section aria-labelledby="invoices-heading" className="rounded-xl border border-border bg-surface p-4" data-testid="invoice-list">
      <h2 id="invoices-heading" className="text-base font-semibold text-fg">
        Invoices
      </h2>
      {invoices.length === 0 ? (
        <p className="mt-2 text-sm text-fg-muted">No invoices yet. Your first GST invoice appears here after the first payment.</p>
      ) : (
        <ul className="mt-2 divide-y divide-border-subtle">
          {invoices.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm" data-testid="invoice-row">
              <span className="flex items-center gap-2 text-fg">
                <FileText className="h-4 w-4 text-fg-subtle" aria-hidden="true" />
                {i.doc_type === "credit_note" ? "Credit note" : "Tax invoice"} {i.number}
              </span>
              <span className="tabular-nums text-fg-secondary">
                {istDate(i.issued_at)} · {formatINR(Number(i.total_paise))}
              </span>
              <a
                href={`/api/billing/invoices/${i.id}/pdf?download=true`}
                className="inline-flex min-h-11 items-center font-semibold text-accent hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                data-testid="invoice-pdf"
              >
                Download PDF<span className="sr-only"> of {i.number}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
