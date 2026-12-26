"use client";

import React, { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { MessageSquare, Receipt } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClassName } from "@/components/ui/button";
import { DataView } from "@/components/ui/data-view";
import type { DataColumn } from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { FilterBar, type AppliedFilter } from "@/components/ui/filter-chip";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Pagination } from "@/components/ui/pagination";
import { SearchField } from "@/components/ui/search-field";
import { notify } from "@/components/ui/toast";
import { StatusChip } from "@/components/clinical/status-chip";
import { clinicDateText, clockOf, ymdLabel } from "@/lib/datetime";
import { formatClinicTime, formatCount } from "@/lib/datetime/format";
import { useClinicTimeZone, useClinicToday } from "@/lib/datetime/client";
import { formatINR } from "@/lib/money";
import { encodeCursor } from "@/lib/pagination/keyset";
import { urlWith, type UrlFilterValues } from "@/lib/pagination/url-filters";
import { useBootstrapDoctors } from "@/lib/session/use-bootstrap";
import { formatTenDigitsDisplay } from "@/lib/utils/phone";
import { sharePrescriptionViaWhatsApp } from "@/features/prescriptions/actions";
import { sendConsolidatedConsultationWhatsApp, shareReceiptViaWhatsApp } from "@/features/billing/actions";
import {
  REGISTER_PAGE_SIZE,
  VISIT_FILTER_SPEC,
  VISIT_PRESETS,
  VISIT_PRESET_LABEL,
  VISIT_SPECIALTIES,
  VISIT_SPECIALTY_LABEL,
  VISIT_STATUSES,
  VISIT_STATUS_LABEL,
  type VisitRow,
  type VisitsPage,
} from "@/features/registers/schema";

type Filters = UrlFilterValues<typeof VISIT_FILTER_SPEC>;
type Change = Partial<Record<keyof Filters & string, string | undefined>>;

export interface VisitsRegisterViewProps {
  filters: Filters;
  pageNumber: number;
  data: VisitsPage | null;
  error: string | null;
  /** consultations:view: the visit opens in the consult; others open the patient. */
  canOpenConsult: boolean;
  /** prescriptions:view: the prescription can be shared. */
  canShareRx: boolean;
}

function timeText(at: string, tz: string): string {
  const { hour, minute } = clockOf(at, tz);
  return formatClinicTime(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
}

/**
 * The clinic visits register (V2-11 11-01, D-1, D-2; DESIGN §6.6, §6.7). Server-paginated: the preset, the filters, the patient search and the keyset
 * cursor are in the URL; a change is a navigation (the page reads `public.visits_page` again). Metrics are of the whole filter. Clinical parts
 * (diagnoses, prescription) come only for the roles that hold them (the database decides). The screen never re-renders by itself: the page shows
 * "Changed on another device" when the schedule or queue version moved.
 */
export function VisitsRegisterView({ filters, pageNumber, data, error, canOpenConsult, canShareRx }: VisitsRegisterViewProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const timeZone = useClinicTimeZone();
  const today = useClinicToday();
  const doctors = useBootstrapDoctors();
  const [query, setQuery] = useState(filters.search ?? "");
  const [addOpen, setAddOpen] = useState(false);
  const [sending, setSending] = useState<Record<string, "sending" | "sent">>({});

  const go = (changes: Change) => {
    setAddOpen(false);
    router.push(`${pathname}${urlWith(VISIT_FILTER_SPEC, filters, changes)}`, { scroll: false });
  };
  const preset = filters.preset ?? "today";
  const setPreset = (next: (typeof VISIT_PRESETS)[number]) =>
    go(next === "today" ? { preset: undefined, start: undefined, end: undefined } : next === "custom" ? { preset: next } : { preset: next, start: undefined, end: undefined });

  const search = (q: string) => {
    const next = q.trim();
    if (next === (filters.search ?? "")) return;
    router.replace(`${pathname}${urlWith(VISIT_FILTER_SPEC, filters, { search: next || undefined })}`, { scroll: false });
  };

  const doctorName = (id: string) => doctors?.find((d) => d.id === id)?.label ?? "Selected doctor";
  const applied: AppliedFilter[] = [];
  if (preset === "custom" && data) {
    applied.push({ id: "dates", label: "Dates", value: data.range.from === data.range.to ? ymdLabel(data.range.from) : `${ymdLabel(data.range.from)} – ${ymdLabel(data.range.to)}` });
  }
  if (filters.doctor) applied.push({ id: "doctor", label: "Doctor", value: doctorName(filters.doctor) });
  if (filters.status) applied.push({ id: "status", label: "Status", value: VISIT_STATUS_LABEL[filters.status] });
  if (filters.specialty) applied.push({ id: "specialty", label: "Specialty", value: VISIT_SPECIALTY_LABEL[filters.specialty] });
  const removeFilter = (id: string) => go(id === "dates" ? { preset: undefined, start: undefined, end: undefined } : { [id]: undefined });

  // V2-11 11-07 (review I L-3): the preset page 1 was read in, carried by the cursor links (`from`), so Previous back to page 1 is the
  // same preset again (it was turned into a custom range).
  const carried = searchParams.get("from");
  const basePreset = (VISIT_PRESETS as readonly string[]).includes(carried ?? "") && carried !== "custom" ? (carried as (typeof VISIT_PRESETS)[number]) : null;
  const hrefFor = (target: number) => {
    if (!data) return pathname;
    const cursor = target > pageNumber ? data.nextCursor : data.prevCursor;
    if (target <= 1 || !cursor) {
      const first = basePreset && preset === "custom" ? { ...filters, preset: basePreset === "today" ? undefined : basePreset, start: undefined, end: undefined } : filters;
      return `${pathname}${urlWith(VISIT_FILTER_SPEC, first)}`;
    }
    // A cursor link carries the range it was read in (a "today" page's cursor must not apply to the next clinic day).
    const pinned = { ...filters, preset: "custom" as const, start: data.range.from, end: data.range.to };
    const from = basePreset ?? (preset === "custom" ? undefined : preset);
    return `${pathname}${urlWith(VISIT_FILTER_SPEC, pinned, {}, { cursor: encodeCursor(cursor), page: String(target), from })}`;
  };

  const share = async (key: string, run: () => Promise<{ success: boolean; error?: string }>, failure: string) => {
    if (sending[key]) return;
    setSending((s) => ({ ...s, [key]: "sending" }));
    try {
      const res = await run();
      if (res.success) {
        setSending((s) => ({ ...s, [key]: "sent" }));
        notify.success("Queued on WhatsApp");
        return;
      }
      notify.error(res.error || failure);
    } catch {
      notify.error(failure);
    }
    setSending((s) => {
      const next = { ...s };
      delete next[key];
      return next;
    });
  };

  const columns: DataColumn<VisitRow>[] = [
    {
      id: "patient",
      header: "Patient",
      list: "title",
      cell: (v) => (
        <div className="min-w-0" data-visit-row={v.id}>
          <Link href={`/patients/${v.patient.id}`} prefetch={false} className="font-medium text-fg underline-offset-2 hover:underline">
            {v.patient.fullName}
          </Link>
          <p className="text-caption text-fg-muted">
            {[v.patient.sex, v.patient.age !== null ? `${v.patient.age}y` : null, v.patient.phone ? formatTenDigitsDisplay(v.patient.phone) : null]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      ),
    },
    { id: "status", header: "Status", list: "status", cell: (v) => <StatusChip status={v.status} balanceDue={v.invoice ? v.invoice.balancePaise / 100 : null} /> },
    {
      id: "when",
      header: "Visit",
      cell: (v) => (
        <span className="whitespace-nowrap text-fg-muted">
          {clinicDateText(v.scheduledAt ?? v.at, timeZone)}, {timeText(v.scheduledAt ?? v.at, timeZone)}
          {v.token !== null ? ` · #${v.token}` : ""}
        </span>
      ),
    },
    { id: "doctor", header: "Doctor", cell: (v) => <span className="whitespace-nowrap">{v.doctor.fullName}</span> },
    {
      id: "notes",
      header: "Diagnosis / reason",
      cell: (v) =>
        v.diagnoses && v.diagnoses.length > 0 ? (
          <span className="flex flex-wrap gap-1">
            {v.diagnoses.map((d, i) => (
              <Badge key={`${d}-${i}`} color="success" size="sm">
                {d}
              </Badge>
            ))}
          </span>
        ) : (
          <span className="text-fg-muted">{v.reason || "—"}</span>
        ),
    },
    {
      id: "rx",
      header: "Prescription",
      cell: (v) =>
        v.prescription && v.prescription.items > 0 ? (
          <span className="whitespace-nowrap">
            {v.prescription.items} {v.prescription.items === 1 ? "medicine" : "medicines"}
            {v.prescription.signed ? <span className="text-fg-muted"> · signed</span> : null}
          </span>
        ) : (
          <span className="text-fg-muted">—</span>
        ),
    },
    {
      id: "bill",
      header: "Bill",
      numeric: true,
      cell: (v) =>
        v.invoice ? (
          <span className="whitespace-nowrap">
            <span className="font-semibold text-fg">{formatINR(v.invoice.totalPaise)}</span>
            <span className={v.invoice.balancePaise > 0 ? "block text-caption text-warning-fg" : "block text-caption text-fg-muted"}>
              {v.invoice.balancePaise > 0 ? `Due ${formatINR(v.invoice.balancePaise)}` : "Paid"}
            </span>
          </span>
        ) : (
          <span className="text-fg-muted">Not billed</span>
        ),
    },
  ];

  const actions = (v: VisitRow) => {
    const hasRx = canShareRx && (Boolean(v.prescription && v.prescription.items > 0) || v.status === "completed");
    const bothKey = `both-${v.id}`;
    const rxKey = `rx-${v.id}`;
    const invKey = v.invoice ? `inv-${v.invoice.id}` : "";
    return (
      <span className="inline-flex items-center gap-1">
        {hasRx && v.invoice ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={Boolean(sending[bothKey])}
            onClick={() => share(bothKey, () => sendConsolidatedConsultationWhatsApp({ visitId: v.id, invoiceId: v.invoice!.id }), "Couldn't send on WhatsApp.")}
            aria-label={`Send the prescription and receipt of ${v.patient.fullName} on WhatsApp`}
            startIcon={<MessageSquare aria-hidden="true" className="size-4" />}
          >
            <span className="hidden sm:inline">{sending[bothKey] === "sent" ? "Queued" : "WhatsApp"}</span>
          </Button>
        ) : hasRx ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={Boolean(sending[rxKey])}
            onClick={() => share(rxKey, () => sharePrescriptionViaWhatsApp(v.prescription?.id ?? v.id), "Couldn't send the prescription.")}
            aria-label={`Send the prescription of ${v.patient.fullName} on WhatsApp`}
            startIcon={<MessageSquare aria-hidden="true" className="size-4" />}
          >
            <span className="hidden sm:inline">{sending[rxKey] === "sent" ? "Queued" : "Rx"}</span>
          </Button>
        ) : v.invoice ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={Boolean(sending[invKey])}
            onClick={() => share(invKey, () => shareReceiptViaWhatsApp(v.invoice!.id), "Couldn't send the receipt.")}
            aria-label={`Send the receipt of ${v.patient.fullName} on WhatsApp`}
            startIcon={<MessageSquare aria-hidden="true" className="size-4" />}
          >
            <span className="hidden sm:inline">{sending[invKey] === "sent" ? "Queued" : "Receipt"}</span>
          </Button>
        ) : null}
        {v.invoice && (
          <a
            href={`/api/invoices/${v.invoice.id}/receipt-pdf`}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClassName({ variant: "ghost", size: "sm" })}
            aria-label={`Print the receipt of ${v.patient.fullName}`}
          >
            <Receipt aria-hidden="true" className="size-4" />
          </a>
        )}
        {canOpenConsult ? (
          <Link href={`/consultation/${v.id}`} className={buttonClassName({ variant: "secondary", size: "sm" })} aria-label={`Open the visit of ${v.patient.fullName}`}>
            Open
          </Link>
        ) : (
          <Link
            href={`/patients/${v.patient.id}`}
            prefetch={false}
            className={buttonClassName({ variant: "secondary", size: "sm" })}
            aria-label={`Open the record of ${v.patient.fullName}`}
          >
            Record
          </Link>
        )}
      </span>
    );
  };

  const addFilter = (
    <AddFilterForm
      key={`${filters.start ?? ""}|${filters.end ?? ""}|${filters.doctor ?? ""}|${filters.status ?? ""}|${filters.specialty ?? ""}`}
      filters={filters}
      range={data?.range ?? { from: today, to: today }}
      doctors={doctors ?? []}
      onApply={go}
    />
  );

  const m = data?.metrics;
  const tile = (label: string, value: string, id: string, note?: string) => (
    <div className="rounded-md border border-border bg-surface p-3" data-visits-metric={id}>
      <p className="text-caption font-medium uppercase tracking-[0.04em] text-fg-muted">{label}</p>
      <p className="text-title-3 font-semibold tabular-nums text-fg">{value}</p>
      {note ? <p className="text-caption text-fg-muted">{note}</p> : null}
    </div>
  );

  return (
    <div className="space-y-4" data-visits-register="">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-title-2 font-semibold text-fg">Visits</h1>
          <p className="text-body-sm text-fg-muted">
            {data ? (data.range.from === data.range.to ? ymdLabel(data.range.from) : `${ymdLabel(data.range.from)} – ${ymdLabel(data.range.to)}`) : "Clinic visits"} · newest first
          </p>
        </div>
        <div className="flex gap-2">
          <Link href="/schedule" className={buttonClassName({ variant: "secondary", size: "sm" })}>
            Calendar
          </Link>
          <Link href="/today" className={buttonClassName({ variant: "secondary", size: "sm" })}>
            Today
          </Link>
        </div>
      </div>

      {m && (
        <section aria-label="Totals of this filter" className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {tile("Visits", formatCount(m.total), "total")}
          {tile("Completed", formatCount(m.completed), "completed")}
          {tile("In clinic", formatCount(m.inConsultation + m.waiting), "in-clinic", `${formatCount(m.inConsultation)} with doctor, ${formatCount(m.waiting)} waiting`)}
          {tile("Billed", formatINR(m.billedPaise), "billed")}
        </section>
      )}

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Date range">
        {VISIT_PRESETS.map((p) => (
          <Button key={p} variant={preset === p ? "primary" : "secondary"} size="sm" aria-pressed={preset === p} onClick={() => setPreset(p)}>
            {VISIT_PRESET_LABEL[p]}
          </Button>
        ))}
      </div>

      <div className="flex flex-col gap-2 md:flex-row md:items-start">
        <SearchField
          value={query}
          onValueChange={setQuery}
          onSearch={search}
          placeholder="Search patient by name, mobile or ABHA"
          aria-label="Search visits by patient"
          wrapperClassName="md:max-w-sm"
          data-visits-search=""
        />
        <FilterBar
          label="Visit filters"
          filters={applied}
          onRemove={removeFilter}
          onClearAll={() => {
            setQuery("");
            router.push(pathname, { scroll: false });
          }}
          addFilter={addFilter}
          addFilterOpen={addOpen}
          onAddFilterOpenChange={setAddOpen}
        />
      </div>

      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}

      {data && (
        <>
          <DataView
            label="Visits"
            columns={columns}
            rows={data.rows}
            rowKey={(v) => v.id}
            actions={actions}
            empty={<EmptyState title="No visits" description="No visit matches this date range, doctor or search." headingLevel={3} />}
          />
          {data.total > 0 && (
            <Pagination
              page={pageNumber}
              pageSize={REGISTER_PAGE_SIZE}
              total={data.total}
              totalCapped={data.totalCapped}
              hasPrevious={data.prevCursor !== null}
              hasNext={data.nextCursor !== null}
              hrefFor={hrefFor}
              label="Visit pages"
            />
          )}
        </>
      )}
    </div>
  );
}

function AddFilterForm({
  filters,
  range,
  doctors,
  onApply,
}: {
  filters: Filters;
  range: { from: string; to: string };
  doctors: ReadonlyArray<{ id: string; label: string }>;
  onApply: (next: Change) => void;
}) {
  const [start, setStart] = useState(filters.start ?? range.from);
  const [end, setEnd] = useState(filters.end ?? range.to);
  const [doctor, setDoctor] = useState(filters.doctor ?? "");
  const [status, setStatus] = useState(filters.status ?? "");
  const [specialty, setSpecialty] = useState(filters.specialty ?? "");
  const custom = (filters.preset ?? "today") === "custom";
  return (
    <form
      className="grid w-72 max-w-full gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onApply({
          ...(custom ? { start, end } : {}),
          doctor: doctor || undefined,
          status: status || undefined,
          specialty: specialty || undefined,
        });
      }}
    >
      {custom && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="From" htmlFor="visits-from">
            <Input id="visits-from" type="date" value={start} max={end || undefined} onChange={(e) => setStart(e.target.value)} required />
          </Field>
          <Field label="To" htmlFor="visits-to">
            <Input id="visits-to" type="date" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} required />
          </Field>
        </div>
      )}
      <Field label="Doctor" htmlFor="visits-doctor">
        <NativeSelect id="visits-doctor" value={doctor} onChange={(e) => setDoctor(e.target.value)}>
          <option value="">All doctors</option>
          {doctors.map((d) => (
            <option key={d.id} value={d.id}>
              {d.label}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Status" htmlFor="visits-status">
        <NativeSelect id="visits-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          {VISIT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {VISIT_STATUS_LABEL[s]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Specialty" htmlFor="visits-specialty">
        <NativeSelect id="visits-specialty" value={specialty} onChange={(e) => setSpecialty(e.target.value)}>
          <option value="">All specialties</option>
          {VISIT_SPECIALTIES.map((s) => (
            <option key={s} value={s}>
              {VISIT_SPECIALTY_LABEL[s]}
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
