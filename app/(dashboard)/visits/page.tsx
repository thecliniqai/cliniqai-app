import React from "react";
import { redirect } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { hasPerm } from "@/lib/permissions";
import { readUrlFilters } from "@/lib/pagination/url-filters";
import { decodeCursor } from "@/lib/pagination/keyset";
import { VISIT_FILTER_SPEC } from "@/features/registers/schema";
import { readVisitsPage } from "@/features/registers/service";
import { ChangedElsewhere } from "@/components/shell/changed-elsewhere";
import { VisitsRegisterView } from "@/components/visits/visits-register-view";

interface VisitsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The clinic visits register (V2-11 11-01, D-1, D-2): server-rendered from the URL (`?preset=&start=&end=&doctor=&status=&specialty=&search=` plus the
 * keyset `cursor` and the page number), ONE database read (`public.visits_page`: 50 rows, the metrics of the whole filter and the clinic versions of the
 * same statement, the basis of the "Changed on another device" notice). The doctors of the filter come from the session bootstrap (no call).
 */
async function VisitsPage(props: VisitsPageProps) {
  let ctx;
  try {
    ctx = await requireServiceContext("appointments:view");
  } catch (err) {
    await redirectIfTenantLocked(err);
    redirect("/today");
  }
  const params = await props.searchParams;
  const filters = readUrlFilters(VISIT_FILTER_SPEC, params);
  const cursor = decodeCursor(firstParam(params.cursor));
  const pageNumber = cursor ? Math.min(Math.max(1, Number.parseInt(firstParam(params.page) ?? "1", 10) || 1), 100_000) : 1;
  const result = await readVisitsPage(ctx, { ...filters, cursor });

  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <ChangedElsewhere domains={["schedule", "queue"]} basis={result.ok ? (result.value.versions ?? undefined) : undefined} />
      <VisitsRegisterView
        filters={filters}
        pageNumber={pageNumber}
        data={result.ok ? result.value : null}
        error={result.ok ? null : result.error.message}
        canOpenConsult={hasPerm(ctx.role, "consultations:view")}
        canShareRx={hasPerm(ctx.role, "prescriptions:view")}
      />
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(VisitsPage);
