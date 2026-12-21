"use client";

import React, { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowUpRight, FileText, Receipt } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClassName } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { FilterBar, type AppliedFilter } from "@/components/ui/filter-chip";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Pagination } from "@/components/ui/pagination";
import { StatusChip } from "@/components/clinical/status-chip";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { formatINR } from "@/lib/money";
import { encodeCursor } from "@/lib/pagination/keyset";
import { urlWith, type UrlFilterValues } from "@/lib/pagination/url-filters";
import { hasPerm } from "@/lib/permissions";
import {
  HISTORY_FILTER_SPEC,
  HISTORY_PAGE_SIZE,
  VISIT_ORIGIN_LABEL,
  VISIT_ORIGIN_TYPES,
  type HistoryPage,
  type HistoryVisit,
} from "@/features/patients/profile-schema";
import { useProfile } from "./profile-context";

type Filters = UrlFilterValues<typeof HISTORY_FILTER_SPEC>;
type Change = Partial<Record<keyof typeof HISTORY_FILTER_SPEC, string | undefined>>;

/**
 * The record's Visits tab (V2-11 11-02, D-4): one keyset page of 20 from `public.patient_history_page`, the filters (type, doctor, from, to) and the
 * cursor in the URL, so a filtered page survives a reload and Back. Clinical parts are present only when the role reads them (the database decides); the
 * prescription PDF is offered only to roles that write prescriptions (09C note).
 */
export function HistoryTab({ filters, pageNumber, data, error }: { filters: Filters; pageNumber: number; data: HistoryPage | null; error: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const { roles } = useProfile();
  const [addOpen, setAddOpen] = useState(false);

  const go = (changes: Change) => {
    setAddOpen(false);
    router.push(`${pathname}${urlWith(HISTORY_FILTER_SPEC, filters, changes)}`, { scroll: false });
  };

  const hrefFor = (target: number) => {
    if (!data) return pathname;
    const cursor = target > pageNumber ? data.nextCursor : data.prevCursor;
    if (target <= 1 || !cursor) return `${pathname}${urlWith(HISTORY_FILTER_SPEC, filters)}`;
    return `${pathname}${urlWith(HISTORY_FILTER_SPEC, filters, {}, { cursor: encodeCursor(cursor), page: String(target) })}`;
  };

  const doctorName = (id: string) => data?.doctors.find((d) => d.id === id)?.fullName ?? "Doctor";
  const applied: AppliedFilter[] = [];
  if (filters.type) applied.push({ id: "type", label: "Type", value: VISIT_ORIGIN_LABEL[filters.type] });
  if (filters.doctor) applied.push({ id: "doctor", label: "Doctor", value: doctorName(filters.doctor) });
  if (filters.from) applied.push({ id: "from", label: "From", value: filters.from });
  if (filters.to) applied.push({ id: "to", label: "To", value: filters.to });

  return (
    <div className="flex flex-col gap-4" data-profile-history="">
      <FilterBar
        label="Visit filters"
        filters={applied}
        onRemove={(id) => go({ [id]: undefined })}
        onClearAll={() => router.push(pathname, { scroll: false })}
        addFilter={<AddFilterForm key={JSON.stringify(filters)} filters={filters} doctors={data?.doctors ?? []} onApply={go} />}
        addFilterOpen={addOpen}
        onAddFilterOpenChange={setAddOpen}
      />

      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}

      {data && (
        <>
          {data.rows.length === 0 ? (
            <EmptyState
              title={applied.length > 0 ? "No visits match" : "No visits yet"}
              description={applied.length > 0 ? "Change or clear the filters." : "Visits appear here once the patient is booked or added to the queue."}
              headingLevel={2}
            />
          ) : (
            <ol className="flex flex-col gap-3" aria-label="Visits">
              {data.rows.map((v) => (
                <VisitCard key={v.id} visit={v} canOpenConsult={hasPerm(roles, "consultations:view")} canPrintRx={hasPerm(roles, "prescriptions:edit")} canReceipt={hasPerm(roles, "billing:view")} />
              ))}
            </ol>
          )}
          {data.total > 0 && (
            <Pagination
              page={pageNumber}
              pageSize={HISTORY_PAGE_SIZE}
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

function timeText(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", timeZone }).format(new Date(instant));
}

function VisitCard({ visit: v, canOpenConsult, canPrintRx, canReceipt }: { visit: HistoryVisit; canOpenConsult: boolean; canPrintRx: boolean; canReceipt: boolean }) {
  const timeZone = useClinicTimeZone();
  const when = v.scheduledAt ?? v.at;
  const hasRx = v.prescription !== null && v.prescription.items.length > 0;
  return (
    <li className="rounded-lg border border-border bg-surface p-4" data-history-visit={v.id}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="text-body font-semibold text-fg">
            {clinicDateText(when, timeZone)} <span className="font-normal text-fg-muted">{timeText(when, timeZone)}</span>
          </p>
          <p className="text-body-sm text-fg-muted">
            {[v.doctor.fullName, v.doctor.qualifications, VISIT_ORIGIN_LABEL[v.originType as keyof typeof VISIT_ORIGIN_LABEL] ?? v.originType, v.token ? `Token ${v.token}` : null]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip status={v.status} />
          {v.invoice && (
            <Badge color={v.invoice.balancePaise > 0 ? "warning" : "gray"} size="sm">
              {v.invoice.number} · {formatINR(v.invoice.totalPaise)}
              {v.invoice.balancePaise > 0 ? ` · due ${formatINR(v.invoice.balancePaise)}` : ""}
            </Badge>
          )}
        </div>
      </div>

      {(v.reason || (v.clinical && v.clinical.chiefComplaints.length > 0)) && (
        <p className="mt-3 text-body-sm text-fg">
          <span className="text-fg-muted">Complaints: </span>
          {[v.reason, ...(v.clinical?.chiefComplaints ?? [])].filter(Boolean).join(", ")}
        </p>
      )}
      {v.diagnoses && v.diagnoses.length > 0 && (
        <p className="mt-1 text-body-sm text-fg">
          <span className="text-fg-muted">Diagnosis: </span>
          {v.diagnoses.map((d) => d.name).join(", ")}
        </p>
      )}

      {(v.clinical || hasRx) && (
        <details className="mt-3 rounded-md bg-surface-soft p-3">
          <summary className="cursor-pointer text-body-sm font-semibold text-fg">Visit details</summary>
          <div className="mt-2 flex flex-col gap-2 text-body-sm text-fg">
            {v.clinical && v.clinical.vitals.length > 0 && <p><span className="text-fg-muted">Vitals: </span>{v.clinical.vitals.join(" · ")}</p>}
            {v.clinical?.notes && <p className="whitespace-pre-line"><span className="text-fg-muted">Notes: </span>{v.clinical.notes}</p>}
            {v.clinical && v.clinical.advice.length > 0 && <p><span className="text-fg-muted">Advice: </span>{v.clinical.advice.join("; ")}</p>}
            {v.clinical && v.clinical.investigations.length > 0 && <p><span className="text-fg-muted">Investigations: </span>{v.clinical.investigations.join(", ")}</p>}
            {hasRx && v.prescription && (
              <div>
                <p className="text-fg-muted">Prescription (version {v.prescription.version}{v.prescription.signedAt ? ", signed" : ""})</p>
                <ul className="mt-1 list-disc ps-5">
                  {v.prescription.items.map((i, n) => (
                    <li key={n}>
                      {i.medicineName}
                      {[i.dosage, i.timing, i.duration].filter(Boolean).length > 0 ? ` · ${[i.dosage, i.timing, i.duration].filter(Boolean).join(" · ")}` : ""}
                      {i.instructions ? ` (${i.instructions})` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </details>
      )}

      {((canPrintRx && hasRx) || (canReceipt && v.invoice) || canOpenConsult) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {canPrintRx && hasRx && (
            <a href={`/api/visits/${v.id}/prescription-pdf`} target="_blank" rel="noopener noreferrer" className={buttonClassName({ variant: "secondary", size: "sm" })}>
              <FileText aria-hidden="true" className="size-4" />
              <span>Prescription PDF</span>
            </a>
          )}
          {canReceipt && v.invoice && (
            <a href={`/api/invoices/${v.invoice.id}/receipt-pdf`} target="_blank" rel="noopener noreferrer" className={buttonClassName({ variant: "secondary", size: "sm" })}>
              <Receipt aria-hidden="true" className="size-4" />
              <span>Receipt</span>
            </a>
          )}
          {canOpenConsult && (
            <Link href={`/consultation/${v.id}`} prefetch={false} className={buttonClassName({ variant: "ghost", size: "sm" })}>
              <span>Open consult</span>
              <ArrowUpRight aria-hidden="true" className="size-4" />
            </Link>
          )}
        </div>
      )}
    </li>
  );
}

function AddFilterForm({ filters, doctors, onApply }: { filters: Filters; doctors: { id: string; fullName: string }[]; onApply: (next: Change) => void }) {
  const [type, setType] = useState(filters.type ?? "");
  const [doctor, setDoctor] = useState(filters.doctor ?? "");
  const [from, setFrom] = useState(filters.from ?? "");
  const [to, setTo] = useState(filters.to ?? "");
  return (
    <form
      className="grid w-64 max-w-full gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onApply({ type: type || undefined, doctor: doctor || undefined, from: from || undefined, to: to || undefined });
      }}
    >
      <Field label="Type" htmlFor="history-type">
        <NativeSelect id="history-type" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">Any type</option>
          {VISIT_ORIGIN_TYPES.map((t) => (
            <option key={t} value={t}>
              {VISIT_ORIGIN_LABEL[t]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Doctor" htmlFor="history-doctor">
        <NativeSelect id="history-doctor" value={doctor} onChange={(e) => setDoctor(e.target.value)}>
          <option value="">Any doctor</option>
          {doctors.map((d) => (
            <option key={d.id} value={d.id}>
              {d.fullName}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="From" htmlFor="history-from">
        <Input id="history-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
      </Field>
      <Field label="To" htmlFor="history-to">
        <Input id="history-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" requiresNetwork={false}>
        Apply filters
      </Button>
    </form>
  );
}
