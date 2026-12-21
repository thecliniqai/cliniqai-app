"use client";

import React, { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { UserPlus } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonClassName } from "@/components/ui/button";
import { DataView } from "@/components/ui/data-view";
import type { DataColumn } from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { SearchField } from "@/components/ui/search-field";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { encodeCursor } from "@/lib/pagination/keyset";
import { urlWith, type UrlFilterValues } from "@/lib/pagination/url-filters";
import { formatTenDigitsDisplay } from "@/lib/utils/phone";
import { PATIENT_FILTER_SPEC, REGISTER_PAGE_SIZE, type PatientRow, type PatientsPage } from "@/features/registers/schema";

type Filters = UrlFilterValues<typeof PATIENT_FILTER_SPEC>;

export interface PatientDirectoryTableProps {
  filters: Filters;
  /** 1-based page number of the keyset page shown. */
  pageNumber: number;
  data: PatientsPage | null;
  error: string | null;
}

/**
 * The patient directory (V2-11 11-01, D-1, D-2; DESIGN §6.6, §6.7). Server-paginated: the search (`?q=`) and the keyset cursor are in the URL; typing
 * replaces the URL 200 ms after the last key (the page reads `public.patients_page` again), never a filter over loaded rows. The rows are a `DataView`
 * (table from 1024 px, list below) with `Pagination` links. A patient link is never prefetched (the record writes `patient.view`, 09E R-9).
 */
export function PatientDirectoryTable({ filters, pageNumber, data, error }: PatientDirectoryTableProps) {
  const router = useRouter();
  const pathname = usePathname();
  const timeZone = useClinicTimeZone();
  const [query, setQuery] = useState(filters.q ?? "");

  const search = (q: string) => {
    const next = q.trim();
    if (next === (filters.q ?? "")) return;
    router.replace(`${pathname}${urlWith(PATIENT_FILTER_SPEC, filters, { q: next || undefined })}`, { scroll: false });
  };

  const hrefFor = (target: number) => {
    if (!data) return pathname;
    const cursor = target > pageNumber ? data.nextCursor : data.prevCursor;
    if (target <= 1 || !cursor) return `${pathname}${urlWith(PATIENT_FILTER_SPEC, filters)}`;
    return `${pathname}${urlWith(PATIENT_FILTER_SPEC, filters, {}, { cursor: encodeCursor(cursor), page: String(target) })}`;
  };

  const columns: DataColumn<PatientRow>[] = [
    {
      id: "name",
      header: "Patient",
      list: "title",
      cell: (p) => (
        // 09E-06 (R-9): no prefetch; opening a record writes `patient.view`.
        <Link href={`/patients/${p.id}`} prefetch={false} className="font-medium text-fg underline-offset-2 hover:underline" data-patient-row={p.id}>
          {p.fullName}
        </Link>
      ),
    },
    {
      id: "phone",
      header: "Mobile",
      cell: (p) => <span className="whitespace-nowrap tabular-nums">{p.phone ? formatTenDigitsDisplay(p.phone) || p.phone : "—"}</span>,
    },
    {
      id: "age",
      header: "Age / sex",
      cell: (p) => (
        <span className="whitespace-nowrap capitalize text-fg-muted">
          {[p.age !== null ? `${p.age} yrs` : null, p.sex].filter(Boolean).join(" · ") || "—"}
        </span>
      ),
    },
    {
      id: "abha",
      header: "ABHA",
      list: "status",
      cell: (p) =>
        p.abhaId ? (
          <Badge color="success" size="sm">
            {p.abhaId}
          </Badge>
        ) : (
          <span className="text-fg-muted">Not linked</span>
        ),
    },
    { id: "registered", header: "Registered", cell: (p) => <span className="whitespace-nowrap text-fg-muted">{clinicDateText(p.createdAt, timeZone)}</span> },
  ];

  const totalText = data ? (data.totalCapped ? "1,000+" : String(data.total)) : null;

  return (
    <div className="space-y-4" data-patients-register="">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-title-2 font-semibold text-fg">Patients</h1>
          <p className="text-body-sm text-fg-muted">
            {totalText !== null ? `${totalText} ${data?.searched ? "found" : "registered"}` : "The clinic's patient directory"}
          </p>
        </div>
        <Link href="/patients?new=1" className={buttonClassName({ variant: "primary", size: "sm" })}>
          <UserPlus aria-hidden="true" className="size-4" />
          <span>Register patient</span>
        </Link>
      </div>

      <SearchField
        value={query}
        onValueChange={setQuery}
        onSearch={search}
        placeholder="Search by name, mobile or ABHA"
        aria-label="Search patients"
        wrapperClassName="sm:max-w-sm"
        data-patients-search=""
      />

      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}

      {data && (
        <>
          <DataView
            label="Patients"
            columns={columns}
            rows={data.rows}
            rowKey={(p) => p.id}
            empty={
              data.searched ? (
                <EmptyState
                  title="No matching patients"
                  description="Check the spelling or the mobile number, or register the patient."
                  headingLevel={3}
                  action={
                    <Link href="/patients?new=1" className={buttonClassName({ variant: "secondary", size: "sm" })}>
                      Register patient
                    </Link>
                  }
                />
              ) : (
                <EmptyState title="No patients registered yet" description="Register the clinic's first patient to start." headingLevel={3} />
              )
            }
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
              label="Patient pages"
            />
          )}
        </>
      )}
    </div>
  );
}
