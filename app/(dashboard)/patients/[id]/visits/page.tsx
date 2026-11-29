import { notFound } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, redirectIfUnauthenticated, withPageAuth } from "@/lib/auth/page";
import { decodeCursor } from "@/lib/pagination/keyset";
import { readUrlFilters } from "@/lib/pagination/url-filters";
import { HISTORY_FILTER_SPEC } from "@/features/patients/profile-schema";
import { readPatientHistory } from "@/features/patients/profile-service";
import { HistoryTab } from "@/components/patients/profile/history-tab";

type Params = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The record's Visits tab (V2-11 11-02, D-4): one `public.patient_history_page` read of the URL's filters and cursor (20 per page). */
async function PatientVisitsPage(props: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const [{ id }, params] = await Promise.all([props.params, props.searchParams]);
  let result;
  try {
    const ctx = await requireServiceContext("patients:view");
    const filters = readUrlFilters(HISTORY_FILTER_SPEC, params);
    const cursor = decodeCursor(first(params.cursor));
    const pageNumber = cursor ? Math.min(Math.max(1, Number.parseInt(first(params.page) ?? "1", 10) || 1), 100_000) : 1;
    const read = await readPatientHistory(ctx, id, { ...filters, cursor });
    result = { filters, pageNumber, read };
  } catch (err) {
    redirectIfUnauthenticated(err);
    await redirectIfTenantLocked(err);
    throw err;
  }
  const { filters, pageNumber, read } = result;
  // A range the database refuses (reversed dates) answers NULL like a foreign record; the URL is the member's own input, so it is shown as "no visits".
  if (read.ok && read.value === null && !filters.from && !filters.to) notFound();
  return (
    <HistoryTab
      key={JSON.stringify(params)}
      filters={filters}
      pageNumber={pageNumber}
      data={read.ok ? read.value ?? { rows: [], doctors: [], nextCursor: null, prevCursor: null, total: 0, totalCapped: false } : null}
      error={read.ok ? null : read.error.message}
    />
  );
}

export default withPageAuth(PatientVisitsPage);
