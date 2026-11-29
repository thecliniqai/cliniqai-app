import React from "react";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { hasPerm } from "@/lib/permissions";
import { readUrlFilters } from "@/lib/pagination/url-filters";
import { decodeCursor } from "@/lib/pagination/keyset";
import { REFERRAL_FILTER_SPEC } from "@/features/registers/schema";
import { readReferralsPage } from "@/features/registers/service";
import { ReferralsRegister } from "@/components/referrals/referrals-register";

export const metadata: Metadata = {
  title: "Referrals Register",
  description: "Manage outbound specialist referrals and inbound transfer records",
};

interface ReferralsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The referrals register (V2-11 11-01, D-1, D-2): server-rendered from the URL (`?dir=inbound&status=&urgency=&q=` plus the keyset `cursor` and the
 * page number), one database read (`public.referrals_page`, consultations:view: the referrals table's own read permission). The page stays open to
 * every role with patients:view (the IA's Records group); a role without consultations:view never saw a row and now reads a notice, with no call.
 */
async function ReferralsPage(props: ReferralsPageProps) {
  let ctx;
  try {
    ctx = await requireServiceContext("patients:view");
  } catch (err) {
    await redirectIfTenantLocked(err);
    redirect("/today");
  }
  const params = await props.searchParams;
  const filters = readUrlFilters(REFERRAL_FILTER_SPEC, params);
  const cursor = decodeCursor(firstParam(params.cursor));
  const pageNumber = cursor ? Math.min(Math.max(1, Number.parseInt(firstParam(params.page) ?? "1", 10) || 1), 100_000) : 1;
  const clinical = hasPerm(ctx.role, "consultations:view");
  const result = clinical ? await readReferralsPage(ctx, { ...filters, cursor }) : null;

  return (
    <div className="mx-auto max-w-7xl">
      <ReferralsRegister
        filters={filters}
        pageNumber={pageNumber}
        data={result?.ok ? result.value : null}
        error={result && !result.ok ? result.error.message : null}
        restricted={!clinical}
        canEdit={hasPerm(ctx.role, "consultations:edit")}
        canManageClinic={hasPerm(ctx.role, "clinic:manage")}
      />
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(ReferralsPage);
