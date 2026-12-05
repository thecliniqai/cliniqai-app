import { formatINR } from "@/lib/money/format";

/**
 * V2-13c 13C-05 (13b-ii FF-17; SUB §14.7): the clinic's refunds beside its invoices (owner/admin), from `public.my_saas_refunds`:
 * amount, status, speed and the credit note that follows a processed refund. Hidden when there are none.
 */
export interface RefundRow {
  amountPaise: number;
  status: string;
  speedRequested: string | null;
  speedProcessed: string | null;
  createdAt: string;
  processedAt: string | null;
  creditNoteNumber: string | null;
}

const STATUS: Record<string, string> = { requested: "In progress", processed: "Refunded", failed: "Failed" };
const SPEED: Record<string, string> = { normal: "normal (5-7 working days)", optimum: "instant where possible", instant: "instant" };

function istDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

export function parseRefunds(raw: unknown): RefundRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const r = x as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === "string" ? v : null);
    if (typeof r.amount_paise !== "number" || typeof r.created_at !== "string") return [];
    return [
      {
        amountPaise: r.amount_paise,
        status: s(r.status) ?? "",
        speedRequested: s(r.speed_requested),
        speedProcessed: s(r.speed_processed),
        createdAt: r.created_at,
        processedAt: s(r.processed_at),
        creditNoteNumber: s(r.credit_note_number),
      },
    ];
  });
}

export function RefundList({ refunds }: { refunds: RefundRow[] }) {
  if (refunds.length === 0) return null;
  return (
    <section aria-labelledby="refunds-heading" className="rounded-xl border border-border bg-surface p-4" data-testid="refund-list">
      <h2 id="refunds-heading" className="text-base font-semibold text-fg">
        Refunds
      </h2>
      <ul className="mt-2 divide-y divide-border-subtle">
        {refunds.map((r, i) => {
          const speed = r.speedProcessed ?? r.speedRequested;
          return (
            <li key={`${r.createdAt}-${i}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm" data-testid="refund-row">
              <span className="text-fg">
                {formatINR(r.amountPaise)} · {STATUS[r.status] ?? r.status}
                {speed ? <span className="text-fg-secondary"> · {SPEED[speed] ?? speed}</span> : null}
              </span>
              <span className="tabular-nums text-fg-secondary">
                {istDate(r.processedAt ?? r.createdAt)}
                {r.creditNoteNumber ? ` · Credit note ${r.creditNoteNumber}` : ""}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
