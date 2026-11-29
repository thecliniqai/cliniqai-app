import React from "react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { hasPerm } from "@/lib/permissions";
import { readCollections } from "@/features/billing/collections-service";
import { COLLECTION_FILTER_SPEC } from "@/features/billing/collections-schema";
import { readUrlFilters } from "@/lib/pagination/url-filters";
import { decodeCursor } from "@/lib/pagination/keyset";
import { ChangedElsewhere } from "@/components/shell/changed-elsewhere";
import { CollectionsRegister } from "@/components/billing/collections-register";

export const metadata: Metadata = {
  title: "Collections",
  description: "Payments and refunds of the clinic, with totals by method.",
};

interface CollectionsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * The collections register (V2-10 10-05, D-13, D-14): server-rendered from the URL (`?from=&to=&method=&kind=&status=&doctor=` plus the keyset `cursor`
 * and the page number), one database read (`public.billing_collections`: the rows, the totals of the whole filter and the clinic versions of the same
 * statement, so the "Changed on another device" notice has an exact basis and the page needs no other call). A NULL date is the clinic's today in the
 * database, so the page reads no zone of its own. `billing` stays a changed-elsewhere screen: it never re-renders by itself.
 */
async function BillingCollectionsPage(props: CollectionsPageProps) {
  let ctx;
  try {
    ctx = await requireServiceContext("billing:view");
  } catch (err) {
    await redirectIfTenantLocked(err);
    redirect("/today");
  }
  const params = await props.searchParams;
  const filters = readUrlFilters(COLLECTION_FILTER_SPEC, params);
  const rawCursor = Array.isArray(params.cursor) ? params.cursor[0] : params.cursor;
  const cursor = decodeCursor(rawCursor);
  const rawPage = Array.isArray(params.page) ? params.page[0] : params.page;
  const pageNumber = cursor ? Math.min(Math.max(1, Number.parseInt(rawPage ?? "1", 10) || 1), 100_000) : 1;
  const result = await readCollections(ctx, { ...filters, cursor });

  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <ChangedElsewhere domains={["billing"]} basis={result.ok ? (result.value.versions ?? undefined) : undefined} />
      <CollectionsRegister
        tenantId={ctx.tenantId}
        filters={filters}
        pageNumber={pageNumber}
        data={result.ok ? result.value : null}
        error={result.ok ? null : result.error.message}
        canCollect={hasPerm(ctx.role, "billing:collect")}
        canRefund={hasPerm(ctx.role, "billing:refund")}
      />
    </div>
  );
}

export default withPageAuth(BillingCollectionsPage);
