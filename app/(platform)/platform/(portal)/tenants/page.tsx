import Link from "next/link";
import { requirePlatformPortal } from "@/features/platform/guard";
import { listTenants, normaliseTenantFilter, TENANT_STATUSES, type TenantListRow } from "@/features/platform/queries";
import { formatPlatformDate } from "@/features/platform/format";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { en } from "@/messages/en";

export const dynamic = "force-dynamic";

/**
 * V2-13c 13C-01 (SUB §9.3 tenant list; D-2): the clinics, newest first, through `platform.tenant_list` (closed columns: status,
 * plan, key dates, comp, owner name and email, member and patient counts). Filter by status and clinic name (GET form).
 */
export default async function PlatformTenantsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePlatformPortal();
  const t = en.platform.tenants;
  const filter = normaliseTenantFilter(await searchParams);
  const rows = await listTenants(filter);

  return (
    <div className="space-y-4" data-platform-tenants>
      <h1 className="text-title-1 font-semibold">{t.title}</h1>
      <form method="get" className="flex flex-wrap items-end gap-3">
        <label className="space-y-1">
          <span className="block text-body-sm font-medium">{t.filter_status}</span>
          <NativeSelect name="status" defaultValue={filter.status ?? ""}>
            <option value="">{t.filter_all}</option>
            {TENANT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {en.subscription.status[s]}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="space-y-1">
          <span className="block text-body-sm font-medium">{t.filter_q}</span>
          <Input name="q" defaultValue={filter.q ?? ""} maxLength={100} />
        </label>
        <Button type="submit" variant="secondary">
          {t.apply}
        </Button>
      </form>
      {rows.length === 0 ? (
        <p className="text-fg-muted">{t.empty}</p>
      ) : (
        <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t.col_clinic}</TableHead>
                <TableHead>{t.col_status}</TableHead>
                <TableHead>{t.col_plan}</TableHead>
                <TableHead>{t.col_dates}</TableHead>
                <TableHead>{t.col_owner}</TableHead>
                <TableHead className="text-right">{t.col_counts}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.tenantId} data-tenant-row={row.tenantId}>
                  <TableCell>
                    <Link href={`/platform/tenants/${row.tenantId}`} className="font-medium underline-offset-4 hover:underline">
                      {row.clinicName}
                    </Link>
                  </TableCell>
                  <TableCell data-tenant-status>
                    {row.status ? en.subscription.status[row.status] : t.no_status}
                    {row.cancelAtPeriodEnd ? ` · ${t.cancelling}` : ""}
                  </TableCell>
                  <TableCell>{row.planCode ?? "—"}</TableCell>
                  <TableCell className="text-body-sm">{keyDates(row).join(" · ") || "—"}</TableCell>
                  <TableCell className="text-body-sm">
                    <div>{row.ownerName ?? "—"}</div>
                    <div className="text-fg-muted">{row.ownerEmail ?? ""}</div>
                  </TableCell>
                  <TableCell className="text-right">
                    {row.memberCount} · {row.patientCount}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </div>
  );
}

function keyDates(row: TenantListRow): string[] {
  const t = en.platform.tenants;
  const out: string[] = [];
  const add = (template: string, iso: string | null) => {
    if (iso) out.push(template.replace("{date}", formatPlatformDate(iso)));
  };
  if (row.status === "trialing") add(t.trial_end, row.trialEnd);
  if (row.status === "active") add(t.period_end, row.currentPeriodEnd);
  if (row.status === "past_due") add(t.grace_until, row.graceUntil);
  if (row.status === "expired") add(t.archive_at, row.archiveAt);
  if (row.status === "expired" || row.status === "archived") add(t.purge_at, row.purgeAt);
  add(t.comp, row.compUntil);
  return out;
}
