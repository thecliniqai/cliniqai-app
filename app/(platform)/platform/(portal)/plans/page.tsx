import { requirePlatformPortal } from "@/features/platform/guard";
import { plansCatalogue } from "@/features/platform/queries";
import { formatPlatformDateTime } from "@/features/platform/format";
import { AddPriceDialog, AvailabilityDialog, EntitlementDialog, SettingsDialog, TermsDialog } from "@/features/platform/plans-forms";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatINR } from "@/lib/money/format";
import { en } from "@/messages/en";

export const dynamic = "force-dynamic";

/**
 * V2-13c 13C-02 (SUB §7, §9.3; Plans & prices): the catalogue through `platform.plans_catalogue` (catalogue data only): each
 * product with its kind, category, availability, trial and grace, price versions (GST-exclusive base, rate, derived charge,
 * cadence, provider plan yes/no, active window) and entitlements; the platform settings. Writes go through dialogs; a product is
 * sold only with an active price that carries a provider plan (the RPC refuses otherwise, PRODUCT_PRICE_REQUIRED).
 */
export default async function PlatformPlansPage() {
  await requirePlatformPortal();
  const t = en.platform.plans;
  const tt = en.platform.tenant;
  const { plans, settings, entitlementKeys } = await plansCatalogue();
  const priced = plans.filter((p) => p.kind !== "trial" && p.status === "active");
  const limitKeys = new Set(entitlementKeys.filter((k) => k.kind === "limit").map((k) => k.key));

  return (
    <div className="space-y-6" data-platform-plans>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-title-1 font-semibold">{t.title}</h1>
        {priced.length > 0 ? <AddPriceDialog plans={priced.map((p) => ({ code: p.code, name: p.name }))} /> : null}
      </div>

      {plans.map((plan) => (
        <section key={plan.code} aria-labelledby={`plan-${plan.code}`} className="space-y-3 rounded-lg border border-border bg-surface p-4" data-plan={plan.code}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <h2 id={`plan-${plan.code}`} className="text-title-3 font-semibold break-words">
                {plan.name} <span className="text-body-sm font-normal text-fg-muted">({plan.code})</span>
              </h2>
              <div className="flex flex-wrap gap-2">
                <Badge color="gray">
                  {t.kind}: {plan.kind}
                </Badge>
                <Badge color="gray">
                  {t.category}: {plan.category}
                </Badge>
                <Badge color={plan.status === "active" ? "success" : "gray"}>
                  {t.status}: {plan.status}
                </Badge>
                <Badge color={plan.purchasable ? "success" : "warning"} data-plan-purchasable={plan.purchasable ? "yes" : "no"}>
                  {t.purchasable}: {plan.purchasable ? tt.yes : tt.no}
                </Badge>
                <Badge color="info">
                  {t.visibility}: {t.visibility_options[plan.visibility]}
                </Badge>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {plan.kind !== "trial" ? <AvailabilityDialog plan={plan} /> : null}
              <TermsDialog plan={plan} />
              <EntitlementDialog plan={plan} keys={entitlementKeys} />
            </div>
          </div>

          <dl className="flex flex-wrap gap-x-6 gap-y-1 text-body-sm" data-plan-terms>
            <div className="flex gap-2">
              <dt className="text-fg-muted">{t.trial_days}</dt>
              <dd className="tabular-nums">{plan.trialDays ?? "—"}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-fg-muted">{t.first_grace}</dt>
              <dd className="tabular-nums">{plan.firstChargeGraceDays}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-fg-muted">{t.renewal_grace}</dt>
              <dd className="tabular-nums" data-plan-renewal-grace>
                {plan.renewalGraceDays}
              </dd>
            </div>
          </dl>

          <h3 className="text-body font-semibold">{t.prices}</h3>
          {plan.prices.length === 0 ? (
            <p className="text-body-sm text-fg-muted">{t.no_prices}</p>
          ) : (
            <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t.billing_model}</TableHead>
                    <TableHead className="text-right">{t.col_base}</TableHead>
                    <TableHead className="text-right">{t.col_tax}</TableHead>
                    <TableHead className="text-right">{t.col_charge}</TableHead>
                    <TableHead>{t.col_interval}</TableHead>
                    <TableHead>{t.col_provider}</TableHead>
                    <TableHead>{t.col_from}</TableHead>
                    <TableHead>{t.col_until}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {plan.prices.map((p) => (
                    <TableRow key={p.id} data-price-row={p.id}>
                      <TableCell>{p.billingModel}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatINR(p.baseAmountPaise)}</TableCell>
                      <TableCell className="text-right tabular-nums">{p.taxRateBp / 100}%</TableCell>
                      <TableCell className="text-right tabular-nums">{formatINR(p.chargeAmountPaise)}</TableCell>
                      <TableCell>{t.interval_value.replace("{count}", String(p.intervalCount)).replace("{interval}", p.interval)}</TableCell>
                      <TableCell>{p.hasProviderPlan ? tt.yes : tt.no}</TableCell>
                      <TableCell className="whitespace-nowrap">{formatPlatformDateTime(p.activeFrom)}</TableCell>
                      <TableCell className="whitespace-nowrap">{p.activeUntil ? formatPlatformDateTime(p.activeUntil) : "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}

          <h3 className="text-body font-semibold">{t.entitlements}</h3>
          {plan.entitlements.length === 0 ? (
            <p className="text-body-sm text-fg-muted">{t.no_entitlements}</p>
          ) : (
            <ul className="flex flex-wrap gap-2" aria-label={`${t.entitlements}: ${plan.name}`}>
              {plan.entitlements.map((e) => (
                <li key={e.key} data-entitlement={e.key}>
                  <Badge color={e.enabled ? "primary" : "gray"}>
                    {e.key}: {e.enabled ? tt.enabled : tt.disabled}
                    {limitKeys.has(e.key) && e.limitValue !== null ? ` · ${e.limitValue}` : ""}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}

      {settings ? (
        <section aria-labelledby="platform-settings" className="space-y-3 rounded-lg border border-border bg-surface p-4" data-platform-settings>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="platform-settings" className="text-title-3 font-semibold">
              {t.section_settings}
            </h2>
            <SettingsDialog settings={settings} />
          </div>
          <dl className="grid grid-cols-[minmax(0,14rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-body-sm">
            {(
              [
                [t.settings.lock_window_days, String(settings.lockWindowDays)],
                [t.settings.purge_after_days, String(settings.purgeAfterDays)],
                [t.settings.pending_charge_buffer_hours, String(settings.pendingChargeBufferHours)],
                [t.settings.public_signup_open, settings.publicSignupOpen ? tt.yes : tt.no],
                [t.settings.supplier_gstin, settings.supplierGstin ?? "—"],
                [t.settings.supplier_state, settings.supplierState ?? "—"],
                [t.settings.supplier_legal_name, settings.supplierLegalName ?? "—"],
                [t.settings.sac, settings.sac ?? "—"],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-fg-muted">{label}</dt>
                <dd className="break-words tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}
    </div>
  );
}
