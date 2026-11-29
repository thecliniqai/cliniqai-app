"use client";

import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import type { ReceiptContent } from "@/features/billing/pdf/receipt-content";
import "./receipt-print.css";

/**
 * The receipt as HTML (V2-10 10-05, P2-10): the same words as the PDF (`buildReceiptContent`), shown in the receipt sheet and printed by the browser. On
 * screen it is the sheet's preview; `ReceiptPrintPortal` mounts a copy at the end of `<body>` that `receipt-print.css` shows only when the page prints, with
 * the `@page` rule of the clinic's paper (A4 or A5) and margins (on pre-printed stationery, the clinic's own margins and no clinic header).
 */
const TONE: Record<string, string> = {
  danger: "text-danger-fg",
  warning: "text-warning-fg",
  success: "text-success-fg",
  strong: "font-semibold text-fg",
};

export function ReceiptView({ content, print = false }: { content: ReceiptContent; print?: boolean }) {
  const c = content;
  return (
    <article
      data-receipt-view={print ? "print" : "screen"}
      className={cn("bg-surface text-fg", print ? "" : "rounded-md border border-border p-4")}
      style={print ? { fontSize: c.paper === "A5" ? "8pt" : "9pt", lineHeight: 1.35 } : undefined}
    >
      <header className="mb-3 flex items-start justify-between gap-3 border-b border-border pb-2" data-receipt-keep="">
        <div>
          {c.clinic && (
            <>
              <p className="text-title-3 font-semibold">{c.clinic.name}</p>
              {c.clinic.address && <p className="text-body-sm text-fg-muted">{c.clinic.address}</p>}
              {c.clinic.contact && <p className="text-body-sm text-fg-muted">{c.clinic.contact}</p>}
              {c.clinic.statutory && <p className="text-body-sm text-fg-muted">{c.clinic.statutory}</p>}
            </>
          )}
        </div>
        <div className="text-right">
          <p className="text-title-3 font-semibold uppercase">{c.title}</p>
          <p className="font-semibold" data-receipt-stamp={c.stamp}>
            {c.stamp}
          </p>
          <p className="text-body-sm text-fg-muted">Receipt: {c.receiptNumber}</p>
          <p className="text-body-sm text-fg-muted">Date: {c.date}</p>
        </div>
      </header>

      <dl className="mb-3 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2" data-receipt-keep="">
        {[...c.meta.left, ...c.meta.right].map(([label, value]) => (
          <div key={label} className="flex gap-2 text-body-sm">
            <dt className="w-24 shrink-0 text-fg-muted">{label}:</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>

      <h3 className="mb-1 text-body-sm font-semibold uppercase">Charges</h3>
      <table className="mb-3 w-full border-collapse text-body-sm">
        <thead>
          <tr className="border-b border-border text-left text-fg-muted">
            <th className="py-1 pr-2 font-medium">#</th>
            <th className="py-1 pr-2 font-medium">Description</th>
            <th className="py-1 pr-2 text-right font-medium">Rate</th>
            <th className="py-1 pr-2 text-right font-medium">Qty</th>
            <th className="py-1 text-right font-medium">Total</th>
          </tr>
        </thead>
        <tbody>
          {c.items.map((it) => (
            <tr key={it.n} className="border-b border-border" data-receipt-keep="">
              <td className="py-1 pr-2">{it.n}</td>
              <td className="py-1 pr-2">
                {it.description} <span className="text-fg-muted">({it.kind})</span>
              </td>
              <td className="py-1 pr-2 text-right tabular-nums">{it.rate}</td>
              <td className="py-1 pr-2 text-right tabular-nums">{it.quantity}</td>
              <td className="py-1 text-right tabular-nums">{it.total}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <dl className="mb-3 ml-auto w-full max-w-64 space-y-0.5 text-body-sm" data-receipt-totals="" data-receipt-keep="">
        {c.totals.map((t) => (
          <div key={t.label} className="flex justify-between gap-3">
            <dt className={t.tone === "strong" ? "font-semibold" : "text-fg-muted"}>{t.label}:</dt>
            <dd className={cn("tabular-nums", t.tone ? TONE[t.tone] : "")}>{t.value}</dd>
          </div>
        ))}
      </dl>

      {c.payments.length > 0 && (
        <section className="mb-3" data-receipt-keep="" data-receipt-payments="">
          <h3 className="mb-1 text-body-sm font-semibold uppercase">Payment Details</h3>
          <ul className="space-y-0.5 text-body-sm">
            {c.payments.map((p, i) => (
              <li key={i} className="flex justify-between gap-3">
                <span>
                  <span className="font-semibold">{p.method}</span>
                  {p.reference ? ` (Ref: ${p.reference})` : ""} · {p.time}
                </span>
                <span className="tabular-nums text-success-fg">{p.amount}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {c.refunds.length > 0 && (
        <section className="mb-3" data-receipt-keep="" data-receipt-refunds="">
          <h3 className="mb-1 text-body-sm font-semibold uppercase">Refund Details</h3>
          <ul className="space-y-0.5 text-body-sm">
            {c.refunds.map((r, i) => (
              <li key={i} className="flex justify-between gap-3">
                <span>
                  <span className="font-semibold">{r.label}</span> {r.method} · {r.time}
                </span>
                <span className="tabular-nums text-danger-fg">{r.amount}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="mt-4 flex items-end justify-between gap-3 border-t border-border pt-2 text-caption text-fg-muted" data-receipt-keep="">
        <p className="max-w-80">{c.footer}</p>
        <p className="border-t border-fg-muted pt-1">Authorised Signatory</p>
      </footer>
    </article>
  );
}

/** The `@page` rule of a receipt: its paper and margins (CSS points, the PDF's). Exported for the tests. */
export function receiptPageRule(content: Pick<ReceiptContent, "paper" | "margins">): string {
  const { top, bottom, side } = content.margins;
  return `@page { size: ${content.paper} portrait; margin: ${top}pt ${side}pt ${bottom}pt ${side}pt; }`;
}

const subscribe = () => () => undefined;

/** Mounts the print copy at the end of `<body>` with its `@page` rule while a receipt is open. Hidden from assistive technology (the sheet shows it). */
export function ReceiptPrintPortal({ content }: { content: ReceiptContent }) {
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  if (!mounted) return null;
  return createPortal(
    <div data-receipt-print-root="" data-paper={content.paper} aria-hidden="true">
      <style>{receiptPageRule(content)}</style>
      <ReceiptView content={content} print />
    </div>,
    document.body,
  );
}
