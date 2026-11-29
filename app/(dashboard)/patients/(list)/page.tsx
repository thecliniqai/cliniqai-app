import React from "react";
import { redirect } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { readUrlFilters } from "@/lib/pagination/url-filters";
import { decodeCursor } from "@/lib/pagination/keyset";
import { PATIENT_FILTER_SPEC } from "@/features/registers/schema";
import { readPatientsPage } from "@/features/registers/service";
import { PatientDirectoryTable } from "@/components/patients/patient-directory-table";

interface PatientsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The patient directory (V2-11 11-01, D-1, D-2): server-rendered from the URL (`?q=` plus the keyset `cursor` and the page number), one database read
 * (`public.patients_page`: 50 rows, the cursors and a count capped at 1,000). No register reads an unbounded set.
 */
async function PatientsPage(props: PatientsPageProps) {
  let ctx;
  try {
    ctx = await requireServiceContext("patients:view");
  } catch (err) {
    await redirectIfTenantLocked(err);
    redirect("/today");
  }
  const params = await props.searchParams;
  const filters = readUrlFilters(PATIENT_FILTER_SPEC, params);
  const cursor = decodeCursor(firstParam(params.cursor));
  const pageNumber = cursor ? Math.min(Math.max(1, Number.parseInt(firstParam(params.page) ?? "1", 10) || 1), 100_000) : 1;
  const result = await readPatientsPage(ctx, { q: filters.q, cursor });

  return (
    <div className="mx-auto max-w-7xl">
      <PatientDirectoryTable
        filters={filters}
        pageNumber={pageNumber}
        data={result.ok ? result.value : null}
        error={result.ok ? null : result.error.message}
      />
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(PatientsPage);
