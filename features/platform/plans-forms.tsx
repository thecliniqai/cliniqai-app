"use client";

import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/ui/money-input";
import { NativeSelect } from "@/components/ui/native-select";
import { formatINR } from "@/lib/money/format";
import { en } from "@/messages/en";
import { ActionDialog } from "./action-dialog";
import {
  createPlanPriceAction,
  setPlanEntitlementAction,
  setPlanTermsAction,
  setProductAvailabilityAction,
  updateSettingsAction,
} from "./actions";
import type { CataloguePlan, EntitlementKey, PlanVisibility, PlatformSettingsView } from "./queries";

/**
 * V2-13c 13C-02 (SUB §7, §9.3; Plans & prices): the catalogue writes. Price versions and availability have no reason in their
 * RPCs (each is audited with its before/after); trial/grace, entitlements and settings take one.
 */
const t = en.platform.plans;
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");
const intOrNull = (text: string): number | null => (/^\d{1,10}$/.test(text.trim()) ? Number(text.trim()) : null);
const VISIBILITIES: readonly PlanVisibility[] = ["public", "coming_soon", "hidden"];

/** GST in basis points from "18" / "18.5" (two decimals at most). */
function taxBp(text: string): number | null {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  const bp = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return bp <= 10_000 ? bp : null;
}

export function AddPriceDialog({ plans }: { plans: readonly Pick<CataloguePlan, "code" | "name">[] }) {
  const [plan, setPlan] = useState(plans[0]?.code ?? "");
  const [base, setBase] = useState<number | null>(null);
  const [tax, setTax] = useState("18");
  const [providerPlan, setProviderPlan] = useState("");
  const [from, setFrom] = useState("");
  const bp = taxBp(tax);
  const ready = plan !== "" && base !== null && base > 0 && bp !== null;
  const preview =
    base !== null && bp !== null
      ? fill(t.add_price.preview, { charge: formatINR(base + Math.round((base * bp) / 10_000)), base: formatINR(base), tax: String(bp / 100) })
      : null;
  return (
    <ActionDialog
      triggerLabel={t.add_price.open}
      triggerVariant="primary"
      title={t.add_price.title}
      submitLabel={t.add_price.submit}
      withReason={false}
      ready={ready}
      dataAttr="add-price-dialog"
      preview={preview}
      onSubmit={() =>
        createPlanPriceAction({ planCode: plan, basePaise: base, taxRateBp: bp, providerPlanId: providerPlan.trim() || null, activeFrom: from || null })
      }
    >
      <Field label={t.add_price.plan} required>
        <NativeSelect value={plan} onChange={(e) => setPlan(e.target.value)}>
          {plans.map((p) => (
            <option key={p.code} value={p.code}>
              {p.name} ({p.code})
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label={t.add_price.base} required>
        <MoneyInput value={base} onValueChange={(paise) => setBase(paise)} />
      </Field>
      <Field label={t.add_price.tax} hint={t.add_price.tax_hint} required>
        <Input kind="decimal" value={tax} onChange={(e) => setTax(e.target.value)} maxLength={6} />
      </Field>
      <Field label={t.add_price.provider_plan} hint={t.add_price.provider_plan_hint}>
        <Input value={providerPlan} onChange={(e) => setProviderPlan(e.target.value)} maxLength={100} autoComplete="off" />
      </Field>
      <Field label={t.add_price.active_from} hint={t.add_price.active_from_hint}>
        <Input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
      </Field>
    </ActionDialog>
  );
}

export function AvailabilityDialog({ plan }: { plan: Pick<CataloguePlan, "code" | "name" | "purchasable" | "visibility"> }) {
  const [purchasable, setPurchasable] = useState(plan.purchasable);
  const [visibility, setVisibility] = useState<PlanVisibility>(plan.visibility);
  const state = (on: boolean, v: PlanVisibility) => fill(on ? t.availability.state_on : t.availability.state_off, { visibility: t.visibility_options[v] });
  return (
    <ActionDialog
      triggerLabel={t.availability.open}
      triggerAriaLabel={fill(t.availability.open_label, { plan: plan.name })}
      title={fill(t.availability.title, { plan: plan.name })}
      submitLabel={t.availability.submit}
      withReason={false}
      ready={purchasable !== plan.purchasable || visibility !== plan.visibility}
      onOpen={() => {
        setPurchasable(plan.purchasable);
        setVisibility(plan.visibility);
      }}
      dataAttr="availability-dialog"
      preview={fill(t.availability.preview, { before: state(plan.purchasable, plan.visibility), after: state(purchasable, visibility) })}
      onSubmit={() => setProductAvailabilityAction({ planCode: plan.code, purchasable, visibility })}
    >
      <Checkbox label={t.availability.purchasable} checked={purchasable} onCheckedChange={(v) => setPurchasable(v === true)} />
      <Field label={t.availability.visibility} required>
        <NativeSelect value={visibility} onChange={(e) => setVisibility(e.target.value as PlanVisibility)}>
          {VISIBILITIES.map((v) => (
            <option key={v} value={v}>
              {t.visibility_options[v]}
            </option>
          ))}
        </NativeSelect>
      </Field>
    </ActionDialog>
  );
}

export function TermsDialog({ plan }: { plan: Pick<CataloguePlan, "code" | "name" | "trialDays" | "firstChargeGraceDays" | "renewalGraceDays"> }) {
  const initial = () => ({
    trial: plan.trialDays === null ? "" : String(plan.trialDays),
    first: String(plan.firstChargeGraceDays),
    renewal: String(plan.renewalGraceDays),
  });
  const [v, setV] = useState(initial);
  const trial = v.trial.trim() === "" ? null : intOrNull(v.trial);
  const first = intOrNull(v.first);
  const renewal = intOrNull(v.renewal);
  const valid =
    (v.trial.trim() === "" || (trial !== null && trial <= 90)) && first !== null && first <= 30 && renewal !== null && renewal <= 30;
  const changed = trial !== plan.trialDays || first !== plan.firstChargeGraceDays || renewal !== plan.renewalGraceDays;
  const none = en.platform.action.none;
  const pair = (label: string, before: number | null, after: number | null) =>
    before === after ? null : `${label}: ${before ?? none} → ${after ?? none}`;
  const preview = [pair(t.trial_days, plan.trialDays, trial), pair(t.first_grace, plan.firstChargeGraceDays, first), pair(t.renewal_grace, plan.renewalGraceDays, renewal)]
    .filter(Boolean)
    .join(" · ");
  return (
    <ActionDialog
      triggerLabel={t.terms.open}
      triggerAriaLabel={fill(t.terms.open_label, { plan: plan.name })}
      title={fill(t.terms.title, { plan: plan.name })}
      description={t.terms.hint}
      submitLabel={t.terms.submit}
      ready={valid && changed}
      onOpen={() => setV(initial())}
      dataAttr="terms-dialog"
      preview={preview || null}
      onSubmit={(reason) =>
        setPlanTermsAction({
          planCode: plan.code,
          trialDays: trial !== plan.trialDays ? trial : null,
          firstChargeGraceDays: first !== plan.firstChargeGraceDays ? first : null,
          renewalGraceDays: renewal !== plan.renewalGraceDays ? renewal : null,
          reason,
        })
      }
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t.trial_days}>
          <Input kind="numeric" value={v.trial} onChange={(e) => setV({ ...v, trial: e.target.value })} maxLength={2} />
        </Field>
        <Field label={t.first_grace} required>
          <Input kind="numeric" value={v.first} onChange={(e) => setV({ ...v, first: e.target.value })} maxLength={2} />
        </Field>
        <Field label={t.renewal_grace} required>
          <Input kind="numeric" value={v.renewal} onChange={(e) => setV({ ...v, renewal: e.target.value })} maxLength={2} />
        </Field>
      </div>
    </ActionDialog>
  );
}

export function EntitlementDialog({
  plan,
  keys,
}: {
  plan: Pick<CataloguePlan, "code" | "name" | "entitlements">;
  keys: readonly EntitlementKey[];
}) {
  const current = (k: string) => plan.entitlements.find((e) => e.key === k);
  const [key, setKey] = useState(keys[0]?.key ?? "");
  const [enabled, setEnabled] = useState(current(keys[0]?.key ?? "")?.enabled ?? true);
  const [limit, setLimit] = useState(String(current(keys[0]?.key ?? "")?.limitValue ?? ""));
  const pick = (k: string) => {
    setKey(k);
    setEnabled(current(k)?.enabled ?? true);
    setLimit(current(k)?.limitValue != null ? String(current(k)?.limitValue) : "");
  };
  const kind = keys.find((k) => k.key === key)?.kind ?? "boolean";
  const limitValue = kind === "limit" ? intOrNull(limit) : null;
  const ready = key !== "" && (kind === "boolean" || limitValue !== null);
  const describe = (on: boolean, max: number | null) =>
    (on ? en.platform.tenant.enabled : en.platform.tenant.disabled) + (max !== null ? ` · ${fill(en.platform.tenant.limit_value, { limit: String(max) })}` : "");
  const before = current(key);
  return (
    <ActionDialog
      triggerLabel={t.entitlement.open}
      triggerAriaLabel={fill(t.entitlement.open_label, { plan: plan.name })}
      title={fill(t.entitlement.title, { plan: plan.name })}
      submitLabel={t.entitlement.submit}
      ready={ready}
      onOpen={() => pick(keys[0]?.key ?? "")}
      dataAttr="entitlement-dialog"
      preview={`${key}: ${before ? describe(before.enabled, before.limitValue) : en.platform.action.none} → ${describe(enabled, limitValue)}`}
      onSubmit={(reason) => setPlanEntitlementAction({ planCode: plan.code, key, enabled, limit: limitValue, reason })}
    >
      <Field label={en.platform.tenant.grant.key} required>
        <NativeSelect value={key} onChange={(e) => pick(e.target.value)}>
          {keys.map((k) => (
            <option key={k.key} value={k.key}>
              {k.key}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Checkbox label={en.platform.tenant.grant.enabled} checked={enabled} onCheckedChange={(v) => setEnabled(v === true)} />
      {kind === "limit" ? (
        <Field label={en.platform.tenant.grant.limit} required>
          <Input kind="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} maxLength={10} />
        </Field>
      ) : null}
    </ActionDialog>
  );
}

type SettingsText = {
  lock_window_days: string;
  purge_after_days: string;
  pending_charge_buffer_hours: string;
  supplier_gstin: string;
  supplier_state: string;
  supplier_legal_name: string;
  sac: string;
};

export function SettingsDialog({ settings }: { settings: PlatformSettingsView }) {
  const s = t.settings;
  const initial = (): SettingsText & { public_signup_open: boolean } => ({
    lock_window_days: String(settings.lockWindowDays),
    purge_after_days: String(settings.purgeAfterDays),
    pending_charge_buffer_hours: String(settings.pendingChargeBufferHours),
    public_signup_open: settings.publicSignupOpen,
    supplier_gstin: settings.supplierGstin ?? "",
    supplier_state: settings.supplierState ?? "",
    supplier_legal_name: settings.supplierLegalName ?? "",
    sac: settings.sac ?? "",
  });
  const [v, setV] = useState(initial);
  const base = initial();
  const patch: Record<string, unknown> = {};
  let valid = true;
  for (const k of ["lock_window_days", "purge_after_days", "pending_charge_buffer_hours"] as const) {
    if (v[k] !== base[k]) {
      const n = intOrNull(v[k]);
      if (n === null || n > 9999) valid = false;
      else patch[k] = n;
    }
  }
  if (v.public_signup_open !== base.public_signup_open) patch.public_signup_open = v.public_signup_open;
  for (const k of ["supplier_gstin", "supplier_state", "supplier_legal_name", "sac"] as const) {
    if (v[k].trim() !== base[k]) patch[k] = k === "supplier_gstin" ? v[k].trim().toUpperCase() : v[k].trim();
  }
  const keys = Object.keys(patch);
  const label = (k: string) => (s as Record<string, string>)[k] ?? k;
  const shown = (k: string, value: unknown) => (typeof value === "boolean" ? (value ? en.platform.tenant.yes : en.platform.tenant.no) : String(value ?? "") || en.platform.action.none);
  const preview = keys.map((k) => `${label(k)}: ${shown(k, (base as Record<string, unknown>)[k])} → ${shown(k, patch[k])}`).join(" · ");
  const text = (k: keyof SettingsText, extra: Partial<React.ComponentProps<typeof Input>> = {}) => (
    <Field label={label(k)}>
      <Input value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} autoComplete="off" {...extra} />
    </Field>
  );
  return (
    <ActionDialog
      triggerLabel={s.open}
      title={s.title}
      submitLabel={s.submit}
      ready={valid && keys.length > 0}
      onOpen={() => setV(initial())}
      dataAttr="settings-dialog"
      preview={preview || s.unchanged}
      onSubmit={(reason) => updateSettingsAction({ patch, reason })}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        {text("lock_window_days", { kind: "numeric", maxLength: 4 })}
        {text("purge_after_days", { kind: "numeric", maxLength: 4 })}
        {text("pending_charge_buffer_hours", { kind: "numeric", maxLength: 4 })}
      </div>
      <Checkbox label={s.public_signup_open} checked={v.public_signup_open} onCheckedChange={(c) => setV({ ...v, public_signup_open: c === true })} />
      <div className="grid gap-3 sm:grid-cols-2">
        {text("supplier_gstin", { maxLength: 15 })}
        {text("supplier_state", { maxLength: 2, kind: "numeric" })}
        {text("supplier_legal_name", { maxLength: 200 })}
        {text("sac", { maxLength: 8, kind: "numeric" })}
      </div>
    </ActionDialog>
  );
}
