import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePlatformPortal } from "@/features/platform/guard";
import { plansCatalogue, reminderUsage, tenantDetail, type ReminderUsage, type TenantDetail } from "@/features/platform/queries";
import { formatPlatformDate, formatPlatformDateTime } from "@/features/platform/format";
import { formatMonthYear } from "@/lib/datetime/format";
import {
  CompDialog,
  ExtendTrialDialog,
  GrantOverrideDialog,
  ReconcileDialog,
  AddReminderCreditsDialog,
  ResetMemberMfaDialog,
  RevokeOverrideDialog,
  SetReminderLimitDialog,
} from "@/features/platform/tenant-actions";
import { ApplyCouponDialog, RefundDialog } from "@/features/platform/coupon-forms";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatINR } from "@/lib/money/format";
import { en } from "@/messages/en";

export const dynamic = "force-dynamic";

/**
 * V2-13c 13C-02 (SUB §9.3 tenant detail; D-2): one clinic through `platform.tenant_detail` (closed jsonb, audited
 * `tenant.detail`): clinic facts, subscription dates and state, masked mandate, owner contact, counts (never a clinical column),
 * the last 50 events, payments, invoices, overrides, provider webhook events (type and time only), members. The actions open
 * dialogs with a reason and a before/after preview.
 */
export default async function PlatformTenantPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePlatformPortal();
  const { id } = await params;
  const detail = await tenantDetail(id);
  if (!detail) notFound();
  const [{ entitlementKeys }, reminders] = await Promise.all([plansCatalogue(), reminderUsage(id)]);
  const t = en.platform.tenant;
  const sub = detail.subscription;
  const tenantId = detail.tenant.id;

  return (
    <div className="space-y-6" data-platform-tenant={tenantId}>
      <div className="space-y-1">
        <Link href="/platform/tenants" className="text-body-sm underline-offset-4 hover:underline">
          {t.back}
        </Link>
        <h1 className="text-title-1 font-semibold break-words">{detail.tenant.name}</h1>
        <p className="text-body-sm text-fg-muted">{t.created.replace("{date}", formatPlatformDate(detail.tenant.createdAt))}</p>
      </div>

      <section aria-labelledby="tenant-actions" className="space-y-2">
        <h2 id="tenant-actions" className="text-title-3 font-semibold">
          {t.section_actions}
        </h2>
        <div className="flex flex-wrap gap-2">
          {sub?.status === "trialing" && sub.trialEnd ? <ExtendTrialDialog tenantId={tenantId} trialEnd={sub.trialEnd} /> : null}
          {sub && sub.status !== "purged" ? <CompDialog tenantId={tenantId} compUntil={sub.compUntil} /> : null}
          {sub && sub.status !== "purged" ? <GrantOverrideDialog tenantId={tenantId} keys={entitlementKeys} overrides={detail.overrides} /> : null}
          {sub?.hasProviderSubscription && sub.status !== "purged" ? <ReconcileDialog tenantId={tenantId} /> : null}
          {sub && sub.status !== "purged" ? <ApplyCouponDialog tenantId={tenantId} /> : null}
        </div>
        {sub && sub.status !== "trialing" ? <p className="text-body-sm text-fg-muted">{t.extend_trial.not_trialing}</p> : null}
        {sub && !sub.hasProviderSubscription ? <p className="text-body-sm text-fg-muted">{t.reconcile.no_provider}</p> : null}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <SubscriptionFacts detail={detail} />
        <div className="space-y-6">
          <section aria-labelledby="tenant-owner" className="space-y-2">
            <h2 id="tenant-owner" className="text-title-3 font-semibold">
              {t.section_owner}
            </h2>
            {detail.owner ? (
              <div className="text-body-sm break-words">
                <div>{detail.owner.name ?? t.empty}</div>
                <div className="text-fg-muted">{detail.owner.email ?? ""}</div>
              </div>
            ) : (
              <p className="text-body-sm text-fg-muted">{t.no_owner}</p>
            )}
          </section>
          <section aria-labelledby="tenant-counts" className="space-y-2">
            <h2 id="tenant-counts" className="text-title-3 font-semibold">
              {t.section_counts}
            </h2>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-body-sm" data-tenant-counts>
              <dt className="text-fg-muted">{t.count_members}</dt>
              <dd className="tabular-nums">{detail.counts.members}</dd>
              <dt className="text-fg-muted">{t.count_patients}</dt>
              <dd className="tabular-nums">{detail.counts.patients}</dd>
              <dt className="text-fg-muted">{t.count_visits}</dt>
              <dd className="tabular-nums">{detail.counts.visits}</dd>
              <dt className="text-fg-muted">{t.count_storage}</dt>
              <dd className="tabular-nums">
                {t.storage_value.replace("{count}", String(detail.counts.storageObjects)).replace("{size}", formatBytes(detail.counts.storageBytes))}
              </dd>
            </dl>
          </section>
        </div>
      </div>

      <ReminderSection tenantId={tenantId} usage={reminders} purged={sub?.status === "purged"} />

      <section aria-labelledby="tenant-overrides" className="space-y-2" data-tenant-overrides>
        <h2 id="tenant-overrides" className="text-title-3 font-semibold">
          {t.section_overrides}
        </h2>
        {detail.overrides.length === 0 ? (
          <p className="text-body-sm text-fg-muted">{t.empty}</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.col_key}</TableHead>
                  <TableHead>{t.col_value}</TableHead>
                  <TableHead>{t.col_expires}</TableHead>
                  <TableHead>{t.col_reason}</TableHead>
                  <TableHead>{t.col_actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.overrides.map((o) => (
                  <TableRow key={o.key} data-override-row={o.key}>
                    <TableCell className="font-medium">{o.key}</TableCell>
                    <TableCell>
                      {o.enabled ? t.enabled : t.disabled}
                      {o.limitValue !== null ? ` · ${t.limit_value.replace("{limit}", String(o.limitValue))}` : ""}
                    </TableCell>
                    <TableCell>{o.expiresAt ? formatPlatformDate(o.expiresAt) : t.never}</TableCell>
                    <TableCell className="text-body-sm break-words">{o.reason ?? ""}</TableCell>
                    <TableCell>
                      <RevokeOverrideDialog tenantId={tenantId} override={o} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>

      <section aria-labelledby="tenant-members" className="space-y-2">
        <h2 id="tenant-members" className="text-title-3 font-semibold">
          {t.section_members}
        </h2>
        {detail.members.length === 0 ? (
          <p className="text-body-sm text-fg-muted">{t.empty}</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.col_name}</TableHead>
                  <TableHead>{t.col_role}</TableHead>
                  <TableHead>{t.col_status}</TableHead>
                  <TableHead>{t.col_actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.members.map((m) => (
                  <TableRow key={m.userId} data-member-row={m.userId}>
                    <TableCell className="font-medium">{m.name ?? t.empty}</TableCell>
                    <TableCell>{m.role}</TableCell>
                    <TableCell>{m.status}</TableCell>
                    <TableCell>
                      <ResetMemberMfaDialog tenantId={tenantId} userId={m.userId} name={m.name ?? m.role} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>

      <section aria-labelledby="tenant-events" className="space-y-2" data-tenant-events>
        <h2 id="tenant-events" className="text-title-3 font-semibold">
          {t.section_events}
        </h2>
        {detail.events.length === 0 ? (
          <p className="text-body-sm text-fg-muted">{t.empty}</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.col_when}</TableHead>
                  <TableHead>{t.col_type}</TableHead>
                  <TableHead>{t.col_change}</TableHead>
                  <TableHead>{t.col_actor}</TableHead>
                  <TableHead>{t.col_reason}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.events.map((e, i) => (
                  <TableRow key={`${e.occurredAt}-${i}`} data-event-type={e.type}>
                    <TableCell className="whitespace-nowrap">{formatPlatformDateTime(e.occurredAt)}</TableCell>
                    <TableCell className="font-medium">{e.type}</TableCell>
                    <TableCell>{e.fromStatus === e.toStatus ? (e.toStatus ?? "") : `${e.fromStatus ?? "—"} → ${e.toStatus ?? "—"}`}</TableCell>
                    <TableCell>{e.actorType ?? ""}</TableCell>
                    <TableCell className="text-body-sm break-words">{e.reason ?? ""}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <section aria-labelledby="tenant-payments" className="space-y-2">
          <h2 id="tenant-payments" className="text-title-3 font-semibold">
            {t.section_payments}
          </h2>
          {detail.payments.length === 0 ? (
            <p className="text-body-sm text-fg-muted">{t.empty}</p>
          ) : (
            <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.col_when}</TableHead>
                    <TableHead className="text-right">{t.col_amount}</TableHead>
                    <TableHead>{t.col_status}</TableHead>
                    <TableHead>{t.col_method}</TableHead>
                    <TableHead className="text-right">{t.col_refunded}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.payments.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="whitespace-nowrap">{formatPlatformDate(p.capturedAt ?? p.createdAt)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatINR(p.amountPaise)}</TableCell>
                      <TableCell>{p.status}</TableCell>
                      <TableCell>{p.method ?? ""}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatINR(p.refundedPaise)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </section>
        <RefundActions tenantId={tenantId} payments={detail.payments} />
        <section aria-labelledby="tenant-invoices" className="space-y-2">
          <h2 id="tenant-invoices" className="text-title-3 font-semibold">
            {t.section_invoices}
          </h2>
          {detail.invoices.length === 0 ? (
            <p className="text-body-sm text-fg-muted">{t.empty}</p>
          ) : (
            <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.col_number}</TableHead>
                    <TableHead>{t.col_doc_type}</TableHead>
                    <TableHead>{t.col_when}</TableHead>
                    <TableHead className="text-right">{t.col_total}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.invoices.map((i) => (
                    <TableRow key={i.id}>
                      <TableCell className="font-medium">{i.number ?? ""}</TableCell>
                      <TableCell>{i.docType ?? ""}</TableCell>
                      <TableCell className="whitespace-nowrap">{i.issuedAt ? formatPlatformDate(i.issuedAt) : ""}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatINR(i.totalPaise)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </section>
      </div>

      <section aria-labelledby="tenant-webhooks" className="space-y-2">
        <h2 id="tenant-webhooks" className="text-title-3 font-semibold">
          {t.section_webhooks}
        </h2>
        {detail.webhookEvents.length === 0 ? (
          <p className="text-body-sm text-fg-muted">{t.empty}</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.col_type}</TableHead>
                  <TableHead>{t.col_received}</TableHead>
                  <TableHead>{t.col_processed}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {detail.webhookEvents.map((w, i) => (
                  <TableRow key={`${w.receivedAt}-${i}`}>
                    <TableCell className="font-medium">{w.eventType}</TableCell>
                    <TableCell className="whitespace-nowrap">{formatPlatformDateTime(w.receivedAt)}</TableCell>
                    <TableCell>
                      {w.failed ? (
                        <Badge color="error">{t.webhook_failed}</Badge>
                      ) : w.processedAt ? (
                        formatPlatformDateTime(w.processedAt)
                      ) : (
                        <Badge color="warning">{t.webhook_pending}</Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>
    </div>
  );
}

function SubscriptionFacts({ detail }: { detail: TenantDetail }) {
  const t = en.platform.tenant;
  const sub = detail.subscription;
  if (!sub) {
    return (
      <section aria-labelledby="tenant-subscription" className="space-y-2">
        <h2 id="tenant-subscription" className="text-title-3 font-semibold">
          {t.section_subscription}
        </h2>
        <p className="text-body-sm text-fg-muted">{t.no_subscription}</p>
      </section>
    );
  }
  const date = (iso: string | null) => (iso ? formatPlatformDate(iso) : null);
  const range = (from: string | null, to: string | null) =>
    from || to ? t.date_range.replace("{from}", date(from) ?? "—").replace("{to}", date(to) ?? "—") : null;
  const mandate = sub.mandateDisplay
    ? `${sub.mandateMethod ? `${sub.mandateMethod} · ` : ""}${sub.mandateDisplay}${sub.mandateRevokedAt ? ` (${t.mandate_revoked.replace("{date}", formatPlatformDate(sub.mandateRevokedAt))})` : ""}`
    : null;
  const rows: Array<[string, React.ReactNode, string?]> = [
    [t.status, sub.status ? en.subscription.status[sub.status] : "—", "status"],
    [t.plan, sub.planCode ?? "—"],
    [t.charge, sub.chargeAmountPaise !== null ? formatINR(sub.chargeAmountPaise) : "—"],
    [t.trial, range(sub.trialStart, sub.trialEnd), "trial"],
    [t.period, range(sub.currentPeriodStart, sub.currentPeriodEnd)],
    [t.access_ends, date(sub.accessEndsAt)],
    [t.access_level, sub.accessLevel],
    [t.grace_until, date(sub.graceUntil)],
    [t.comp_until, date(sub.compUntil), "comp"],
    [t.cancel_at_period_end, sub.cancelAtPeriodEnd ? t.yes : null],
    [t.expired_at, date(sub.expiredAt)],
    [t.archive_at, date(sub.archiveAt)],
    [t.purge_at, date(sub.purgeAt)],
    [t.provider, sub.provider ? `${sub.provider}${sub.providerStatus ? ` · ${sub.providerStatus}` : ""}` : null],
    [t.provider_subscription, sub.hasProviderSubscription ? t.yes : t.no],
    [t.provider_synced, sub.providerSyncedAt ? formatPlatformDateTime(sub.providerSyncedAt) : null],
    [t.mandate, mandate],
  ];
  return (
    <section aria-labelledby="tenant-subscription" className="space-y-2">
      <h2 id="tenant-subscription" className="text-title-3 font-semibold">
        {t.section_subscription}
      </h2>
      <dl className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-body-sm">
        {rows
          .filter(([, value]) => value !== null && value !== undefined)
          .map(([label, value, key]) => (
            <div key={label} className="contents" {...(key ? { [`data-sub-${key}`]: "" } : {})}>
              <dt className="text-fg-muted">{label}</dt>
              <dd className="break-words tabular-nums">{value}</dd>
            </div>
          ))}
      </dl>
    </section>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** 13C-05: one Refund per refundable payment, outside the sideways-scrolling table (a wide table's last column is off screen at 360 px). */
function RefundActions({ tenantId, payments }: { tenantId: string; payments: TenantDetail["payments"] }) {
  const refundable = payments.filter(
    (p) => (p.status === "captured" || p.status === "refunded") && p.capturedAt !== null && p.amountPaise > p.refundedPaise,
  );
  if (refundable.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2" data-refund-actions>
      {refundable.map((p) => (
        <RefundDialog
          key={p.id}
          tenantId={tenantId}
          paymentId={p.id}
          refundablePaise={p.amountPaise - p.refundedPaise}
          label={`Refund ${formatINR(p.amountPaise)} of ${formatPlatformDate(p.capturedAt ?? p.createdAt)}`}
        />
      ))}
    </div>
  );
}

/** CLQ-16: this month's appointment reminders of the clinic and the two controls (monthly limit, extra reminders this month). */
function ReminderSection({ tenantId, usage, purged }: { tenantId: string; usage: ReminderUsage | null; purged: boolean }) {
  const r = en.platform.tenant.reminders;
  return (
    <section aria-labelledby="tenant-reminders" className="space-y-2" data-tenant-reminders>
      <h2 id="tenant-reminders" className="text-title-3 font-semibold">
        {r.section}
      </h2>
      {usage ? (
        <>
          <dl className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-body-sm">
            <dt className="text-fg-muted">{r.month}</dt>
            <dd className="tabular-nums">{formatMonthYear(usage.month)}</dd>
            <dt className="text-fg-muted">{r.sent}</dt>
            <dd className="tabular-nums" data-reminder-sent>{usage.sent}</dd>
            <dt className="text-fg-muted">{r.monthly_limit}</dt>
            <dd className="tabular-nums" data-reminder-monthly-limit>{usage.monthlyLimit}</dd>
            <dt className="text-fg-muted">{r.credits}</dt>
            <dd className="tabular-nums" data-reminder-credits>{usage.credits}</dd>
            <dt className="text-fg-muted">{r.limit}</dt>
            <dd className="tabular-nums" data-reminder-limit>{usage.limit}</dd>
          </dl>
          {!purged ? (
            <div className="flex flex-wrap gap-2">
              <SetReminderLimitDialog tenantId={tenantId} monthlyLimit={usage.monthlyLimit} />
              <AddReminderCreditsDialog tenantId={tenantId} limit={usage.limit} />
            </div>
          ) : null}
        </>
      ) : (
        <p className="text-body-sm text-fg-muted">{r.unavailable}</p>
      )}
    </section>
  );
}
