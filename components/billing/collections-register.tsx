"use client";

import React, { useState } from "react";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import { FileSpreadsheet, Receipt } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge, type BadgeColor } from "@/components/ui/badge";
import { Button, buttonClassName } from "@/components/ui/button";
import { DataView } from "@/components/ui/data-view";
import type { DataColumn } from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { FilterBar, type AppliedFilter } from "@/components/ui/filter-chip";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Pagination } from "@/components/ui/pagination";
import { addDaysYmd, startOfMonthYmd, ymdLabel } from "@/lib/datetime";
import { formatCount } from "@/lib/datetime/format";
import { useClinicTimeZone, useClinicToday } from "@/lib/datetime/client";
import { formatINR } from "@/lib/money";
import { encodeCursor } from "@/lib/pagination/keyset";
import { urlWith, type UrlFilterValues } from "@/lib/pagination/url-filters";
import { useBootstrapDoctors } from "@/lib/session/use-bootstrap";
import {
  COLLECTION_FILTER_SPEC,
  COLLECTION_KINDS,
  COLLECTION_METHODS,
  COLLECTION_STATUSES,
  COLLECTIONS_PAGE_SIZE,
  KIND_LABEL,
  METHOD_LABEL,
  movementTimeText,
  type CollectionRow,
  type CollectionsPage,
} from "@/features/billing/collections-schema";

const InvoiceSheet = dynamic(() => import("@/components/billing/invoice-sheet").then((m) => m.InvoiceSheet), { ssr: false });
const ReceiptModal = dynamic(() => import("@/components/billing/receipt-modal").then((m) => m.ReceiptModal), { ssr: false });

type Filters = UrlFilterValues<typeof COLLECTION_FILTER_SPEC>;

export interface CollectionsRegisterProps {
  tenantId: string;
  filters: Filters;
  /** 1-based page number of the keyset page shown (for "Showing 51–100 of N"). */
  pageNumber: number;
  data: CollectionsPage | null;
  error: string | null;
  canCollect: boolean;
  canRefund: boolean;
}

const STATUS_LABEL: Record<string, string> = { issued: "Issued", paid: "Paid", cancelled: "Cancelled", void: "Void", draft: "Draft" };
const STATUS_COLOR: Record<string, BadgeColor> = { issued: "warning", paid: "success", cancelled: "gray", void: "error", draft: "gray" };
const KIND_FILTER_LABEL: Record<(typeof COLLECTION_KINDS)[number], string> = { payment: "Payments", refund: "Refunds" };

/**
 * The collections register (V2-10 10-05, D-13, D-14; DESIGN §6.6, §6.7). Server-paginated: the filters and the keyset cursor are in the URL, a change is a
 * navigation (the page reads the register again from the database), never a client filter over loaded rows. Filters are `FilterChip`s (applied) and the
 * "+ Filter" popover; the rows are a `DataView` (the table from 1024 px, the list below) with `Pagination` (links); totals are of the WHOLE filter. Refunds
 * are negative rows (−₹200). "Export CSV" downloads the filter from the server (every row, `private, no-store`). Each row opens the bill (the invoice
 * sheet: lines, payments, refunds and the corrections the role holds) and the receipt. The screen never re-renders by itself: the page shows "Changed on
 * another device" when the clinic's billing version moved (D-14).
 */
export function CollectionsRegister({ tenantId, filters, pageNumber, data, error, canCollect, canRefund }: CollectionsRegisterProps) {
  const router = useRouter();
  const pathname = usePathname();
  const timeZone = useClinicTimeZone();
  const today = useClinicToday();
  const doctors = useBootstrapDoctors();
  const [sheet, setSheet] = useState<{ invoiceId: string; title: string } | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const from = data?.range.from ?? filters.from ?? today;
  const to = data?.range.to ?? filters.to ?? from;
  const go = (changes: Partial<Record<keyof Filters & string, string | undefined>>) => {
    setAddOpen(false);
    router.push(`${pathname}${urlWith(COLLECTION_FILTER_SPEC, filters, changes)}`, { scroll: false });
  };
  const setRange = (start: string, end: string) =>
    go(start === today && end === today ? { from: undefined, to: undefined } : { from: start, to: end });

  const doctorLabel = (id: string) => doctors?.find((d) => d.id === id)?.label ?? "Selected doctor";
  const applied: AppliedFilter[] = [];
  if (filters.from || filters.to) applied.push({ id: "dates", label: "Dates", value: from === to ? ymdLabel(from) : `${ymdLabel(from)} – ${ymdLabel(to)}` });
  if (filters.method) applied.push({ id: "method", label: "Method", value: METHOD_LABEL[filters.method as keyof typeof METHOD_LABEL] });
  if (filters.kind) applied.push({ id: "kind", label: "Kind", value: KIND_FILTER_LABEL[filters.kind as keyof typeof KIND_FILTER_LABEL] });
  if (filters.status) applied.push({ id: "status", label: "Bill", value: STATUS_LABEL[filters.status] ?? filters.status });
  if (filters.doctor) applied.push({ id: "doctor", label: "Doctor", value: doctorLabel(filters.doctor) });

  const removeFilter = (id: string) => go(id === "dates" ? { from: undefined, to: undefined } : { [id]: undefined });
  const csvHref = `/api/billing/collections/csv${urlWith(COLLECTION_FILTER_SPEC, { ...filters, from, to })}`;

  // 10-06 (independent review 4): Next / Previous exist when the read answered a cursor (not from the count), and a cursor link carries the dates of the
  // range it was read in (a "today" page's cursor must not apply to the next clinic day after midnight).
  const hrefFor = (target: number) => {
    if (!data) return pathname;
    const cursor = target > pageNumber ? data.nextCursor : data.prevCursor;
    if (target <= 1 || !cursor) return `${pathname}${urlWith(COLLECTION_FILTER_SPEC, filters)}`;
    return `${pathname}${urlWith(COLLECTION_FILTER_SPEC, { ...filters, from: data.range.from, to: data.range.to }, {}, { cursor: encodeCursor(cursor), page: String(target) })}`;
  };

  const columns: DataColumn<CollectionRow>[] = [
    {
      id: "patient",
      header: "Patient",
      list: "title",
      cell: (r) => (
        <button
          type="button"
          className="cursor-pointer text-left font-medium text-fg underline-offset-2 hover:underline"
          onClick={() => setSheet({ invoiceId: r.invoiceId, title: r.patientName })}
          aria-label={`Open the bill of ${r.patientName}, ${r.invoiceNumber}`}
          data-collection-row-bill={r.invoiceId}
        >
          {r.patientName}
        </button>
      ),
    },
    {
      id: "status",
      header: "Bill",
      list: "status",
      cell: (r) => (
        <Badge color={STATUS_COLOR[r.invoiceStatus] ?? "gray"} size="sm">
          {STATUS_LABEL[r.invoiceStatus] ?? r.invoiceStatus}
        </Badge>
      ),
    },
    { id: "at", header: "Time", cell: (r) => <span className="whitespace-nowrap text-fg-muted">{movementTimeText(r.at, timeZone)}</span> },
    { id: "invoice", header: "Invoice", cell: (r) => <span className="whitespace-nowrap">{r.invoiceNumber}</span> },
    {
      id: "method",
      header: "Method",
      cell: (r) => (
        <span className="whitespace-nowrap">
          {r.kind === "payment" ? METHOD_LABEL[r.method] : `${KIND_LABEL[r.kind]} · ${METHOD_LABEL[r.method]}`}
          {r.reference ? <span className="text-fg-muted"> · {r.reference}</span> : null}
        </span>
      ),
    },
    { id: "doctor", header: "Doctor", cell: (r) => <span className="whitespace-nowrap">{r.doctorName ?? "—"}</span> },
    {
      id: "amount",
      header: "Amount",
      numeric: true,
      cell: (r) => (
        <span data-collection-amount="" className={r.amountPaise < 0 ? "font-semibold text-danger-fg" : "font-semibold text-fg"}>
          {formatINR(r.amountPaise)}
        </span>
      ),
    },
  ];

  const addFilter = (
    <AddFilterForm
      key={`${from}|${to}|${filters.method ?? ""}|${filters.kind ?? ""}|${filters.status ?? ""}|${filters.doctor ?? ""}`}
      from={from}
      to={to}
      filters={filters}
      doctors={doctors ?? []}
      onApply={(next) => go(next)}
      today={today}
    />
  );

  return (
    <div className="space-y-4" data-collections-register="">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-title-2 font-semibold text-fg">Collections</h1>
          <p className="text-body-sm text-fg-muted">
            {from === to ? ymdLabel(from) : `${ymdLabel(from)} – ${ymdLabel(to)}`} · payments and refunds, newest first
          </p>
        </div>
        <a href={csvHref} download className={buttonClassName({ variant: "secondary", size: "sm" })} data-collections-csv="">
          <FileSpreadsheet aria-hidden="true" className="size-4" />
          <span>Export CSV</span>
        </a>
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Date range">
        <Button variant={!filters.from && !filters.to ? "primary" : "secondary"} size="sm" onClick={() => setRange(today, today)}>
          Today
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setRange(addDaysYmd(today, -1), addDaysYmd(today, -1))}>
          Yesterday
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setRange(addDaysYmd(today, -6), today)}>
          Last 7 days
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setRange(startOfMonthYmd(today), today)}>
          This month
        </Button>
      </div>

      <FilterBar
        label="Collection filters"
        filters={applied}
        onRemove={removeFilter}
        onClearAll={() => router.push(pathname, { scroll: false })}
        addFilter={addFilter}
        addFilterOpen={addOpen}
        onAddFilterOpenChange={setAddOpen}
      />

      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}

      {data && <Totals data={data} />}

      {data && (
        <>
          <DataView
            label="Collections"
            columns={columns}
            rows={data.rows}
            rowKey={(r) => r.id}
            actions={(r) => (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setReceipt(r.invoiceId)}
                aria-label={`Receipt of ${r.invoiceNumber}`}
                startIcon={<Receipt aria-hidden="true" className="size-4" />}
              >
                <span className="hidden sm:inline">Receipt</span>
              </Button>
            )}
            empty={<EmptyState title="No payments or refunds" description="Nothing was collected or refunded for this filter." headingLevel={3} />}
          />
          {data.totals.count > 0 && (
            <Pagination
              page={pageNumber}
              pageSize={COLLECTIONS_PAGE_SIZE}
              total={data.totals.count}
              hasPrevious={data.prevCursor !== null}
              hasNext={data.nextCursor !== null}
              hrefFor={hrefFor}
              label="Collections pages"
            />
          )}
        </>
      )}

      <InvoiceSheet
        tenantId={tenantId}
        invoiceId={sheet?.invoiceId ?? null}
        title={sheet?.title}
        onOpenChange={(open) => !open && setSheet(null)}
        canCollect={canCollect}
        canRefund={canRefund}
      />
      {receipt && <ReceiptModal isOpen onClose={() => setReceipt(null)} invoiceId={receipt} />}
    </div>
  );
}

function Totals({ data }: { data: CollectionsPage }) {
  const t = data.totals;
  const tile = (label: string, paise: number, id: string, tone?: "danger") => (
    <div className="rounded-md border border-border bg-surface p-3" data-collections-total={id}>
      <p className="text-caption font-medium uppercase tracking-[0.04em] text-fg-muted">{label}</p>
      <p className={tone === "danger" && paise !== 0 ? "text-title-3 font-semibold tabular-nums text-danger-fg" : "text-title-3 font-semibold tabular-nums text-fg"}>
        {formatINR(paise)}
      </p>
    </div>
  );
  return (
    <section aria-label="Totals of this filter" className="space-y-2">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
        {tile("Collected", t.collectedPaise, "collected")}
        {tile("Refunded", -t.refundedPaise, "refunded", "danger")}
        {tile("Net", t.netPaise, "net")}
      </div>
      <div className="grid grid-cols-3 gap-2">
        {COLLECTION_METHODS.map((m) => (
          <div key={m} className="rounded-md border border-border bg-surface-soft px-3 py-2" data-collections-method={m}>
            <p className="text-caption text-fg-muted">Net {METHOD_LABEL[m]}</p>
            <p className="text-body-sm font-semibold tabular-nums text-fg">{formatINR(t.byMethod[m].netPaise)}</p>
          </div>
        ))}
      </div>
      <p className="text-caption text-fg-muted">
        {t.count === 1 ? "1 payment or refund" : `${formatCount(t.count)} payments and refunds`} in this filter
      </p>
    </section>
  );
}

function AddFilterForm({
  from,
  to,
  filters,
  doctors,
  today,
  onApply,
}: {
  from: string;
  to: string;
  filters: Filters;
  doctors: ReadonlyArray<{ id: string; label: string }>;
  today: string;
  onApply: (next: Partial<Record<keyof Filters & string, string | undefined>>) => void;
}) {
  const [start, setStart] = useState(from);
  const [end, setEnd] = useState(to);
  const [method, setMethod] = useState(filters.method ?? "");
  const [kind, setKind] = useState(filters.kind ?? "");
  const [status, setStatus] = useState(filters.status ?? "");
  const [doctor, setDoctor] = useState(filters.doctor ?? "");
  const isToday = start === today && end === today;
  return (
    <form
      className="grid w-72 max-w-full gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onApply({
          from: isToday ? undefined : start,
          to: isToday ? undefined : end,
          method: method || undefined,
          kind: kind || undefined,
          status: status || undefined,
          doctor: doctor || undefined,
        });
      }}
    >
      <div className="grid grid-cols-2 gap-2">
        <Field label="From" htmlFor="collections-from">
          <Input id="collections-from" type="date" value={start} max={end || undefined} onChange={(e) => setStart(e.target.value)} required />
        </Field>
        <Field label="To" htmlFor="collections-to">
          <Input id="collections-to" type="date" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} required />
        </Field>
      </div>
      <Field label="Method" htmlFor="collections-method">
        <NativeSelect id="collections-method" value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="">All methods</option>
          {COLLECTION_METHODS.map((m) => (
            <option key={m} value={m}>
              {METHOD_LABEL[m]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Kind" htmlFor="collections-kind">
        <NativeSelect id="collections-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Payments and refunds</option>
          {COLLECTION_KINDS.map((k) => (
            <option key={k} value={k}>
              {KIND_FILTER_LABEL[k]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Bill status" htmlFor="collections-status">
        <NativeSelect id="collections-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          {COLLECTION_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Doctor" htmlFor="collections-doctor">
        <NativeSelect id="collections-doctor" value={doctor} onChange={(e) => setDoctor(e.target.value)}>
          <option value="">All doctors</option>
          {doctors.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Button type="submit" size="sm" requiresNetwork={false}>
        Apply filters
      </Button>
    </form>
  );
}
