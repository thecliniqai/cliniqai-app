"use client";

import { useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { DEFAULT_CLINIC_TZ, isYmd, zonedDateTimeToUtcIso } from "@/lib/datetime";
import { en } from "@/messages/en";
import { ActionDialog } from "./action-dialog";
import {
  addReminderCreditsAction,
  extendTrialAction,
  grantOverrideAction,
  requestReconcileAction,
  resetMemberMfaAction,
  revokeOverrideAction,
  setCompAction,
  setReminderLimitAction,
} from "./actions";
import { formatPlatformDate } from "./format";
import type { EntitlementKey, TenantOverride } from "./queries";

/**
 * V2-13c 13C-02 (SUB §9.3): the tenant detail's actions, each in an {@link ActionDialog} with its before/after preview and a
 * required reason. The clinic id is the page's (the RPC authorises it); nothing here decides access.
 */
const t = en.platform.tenant;
const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");
const intOrNull = (text: string): number | null => (/^\d{1,10}$/.test(text.trim()) ? Number(text.trim()) : null);
/** "2026-12-24" → the end of that IST day as an ISO instant (what the action sends). */
const istDayEnd = (day: string): string | null => (isYmd(day) ? zonedDateTimeToUtcIso(day, "23:59:59", DEFAULT_CLINIC_TZ) : null);

export function ExtendTrialDialog({ tenantId, trialEnd }: { tenantId: string; trialEnd: string }) {
  const [days, setDays] = useState("7");
  const n = intOrNull(days);
  const valid = n !== null && n >= 1 && n <= 90;
  const after = valid ? new Date(new Date(trialEnd).getTime() + n * 86_400_000).toISOString() : null;
  return (
    <ActionDialog
      triggerLabel={t.extend_trial.open}
      title={t.extend_trial.title}
      submitLabel={t.extend_trial.submit}
      ready={valid}
      onOpen={() => setDays("7")}
      dataAttr="extend-trial-dialog"
      preview={fill(t.extend_trial.preview, { before: formatPlatformDate(trialEnd), after: after ? formatPlatformDate(after) : en.platform.action.none })}
      onSubmit={(reason) => extendTrialAction({ targetTenantId: tenantId, days: n, reason })}
    >
      <Field label={t.extend_trial.days} hint={t.extend_trial.days_hint} required>
        <Input kind="numeric" value={days} onChange={(e) => setDays(e.target.value)} maxLength={2} />
      </Field>
    </ActionDialog>
  );
}

export function CompDialog({ tenantId, compUntil }: { tenantId: string; compUntil: string | null }) {
  const [day, setDay] = useState("");
  const [clear, setClear] = useState(false);
  const until = clear ? null : istDayEnd(day);
  const ready = clear ? compUntil !== null : until !== null;
  const none = en.platform.action.none;
  return (
    <ActionDialog
      triggerLabel={t.comp.open}
      title={t.comp.title}
      submitLabel={t.comp.submit}
      ready={ready}
      onOpen={() => {
        setDay("");
        setClear(false);
      }}
      dataAttr="comp-dialog"
      preview={fill(t.comp.preview, { before: compUntil ? formatPlatformDate(compUntil) : none, after: until ? formatPlatformDate(until) : none })}
      onSubmit={(reason) => setCompAction({ targetTenantId: tenantId, until: clear ? null : day, reason })}
    >
      <Field label={t.comp.until} hint={t.comp.until_hint}>
        <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} disabled={clear} />
      </Field>
      {compUntil ? <Checkbox label={t.comp.clear} checked={clear} onCheckedChange={(v) => setClear(v === true)} /> : null}
    </ActionDialog>
  );
}

export function GrantOverrideDialog({
  tenantId,
  keys,
  overrides,
}: {
  tenantId: string;
  keys: readonly EntitlementKey[];
  overrides: readonly TenantOverride[];
}) {
  const [key, setKey] = useState(keys[0]?.key ?? "");
  const [enabled, setEnabled] = useState(true);
  const [limit, setLimit] = useState("");
  const [expires, setExpires] = useState("");
  const kind = keys.find((k) => k.key === key)?.kind ?? "boolean";
  const limitValue = kind === "limit" && enabled ? intOrNull(limit) : null;
  const ready = key !== "" && (kind === "boolean" || !enabled || limitValue !== null);
  const existing = overrides.find((o) => o.key === key);
  const describe = (on: boolean, max: number | null) =>
    (on ? t.enabled : t.disabled) + (max !== null ? ` · ${fill(t.limit_value, { limit: String(max) })}` : "");
  const before = existing ? describe(existing.enabled, existing.limitValue) : t.grant.plan_default;
  const after = describe(enabled, limitValue) + (expires ? ` · ${t.col_expires} ${formatPlatformDate(istDayEnd(expires) ?? "")}` : "");
  return (
    <ActionDialog
      triggerLabel={t.grant.open}
      title={t.grant.title}
      submitLabel={t.grant.submit}
      ready={ready}
      onOpen={() => {
        setEnabled(true);
        setLimit("");
        setExpires("");
      }}
      dataAttr="grant-override-dialog"
      preview={fill(t.grant.preview, { key, before, after })}
      onSubmit={(reason) =>
        grantOverrideAction({
          targetTenantId: tenantId,
          key,
          enabled,
          limit: kind === "limit" && enabled ? limitValue : null,
          expiresOn: expires || null,
          reason,
        })
      }
    >
      <Field label={t.grant.key} required>
        <NativeSelect value={key} onChange={(e) => setKey(e.target.value)}>
          {keys.map((k) => (
            <option key={k.key} value={k.key}>
              {k.key}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Checkbox label={t.grant.enabled} checked={enabled} onCheckedChange={(v) => setEnabled(v === true)} />
      {kind === "limit" && enabled ? (
        <Field label={t.grant.limit} hint={t.grant.limit_hint} required>
          <Input kind="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} maxLength={10} />
        </Field>
      ) : null}
      <Field label={t.grant.expires}>
        <Input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
      </Field>
    </ActionDialog>
  );
}

export function RevokeOverrideDialog({ tenantId, override }: { tenantId: string; override: TenantOverride }) {
  const state = (override.enabled ? t.enabled : t.disabled) + (override.limitValue !== null ? ` · ${fill(t.limit_value, { limit: String(override.limitValue) })}` : "");
  return (
    <ActionDialog
      triggerLabel={t.revoke.open}
      triggerAriaLabel={fill(t.revoke.open_label, { key: override.key })}
      triggerVariant="danger-quiet"
      title={t.revoke.title}
      submitLabel={t.revoke.submit}
      submitVariant="danger"
      dataAttr="revoke-override-dialog"
      preview={fill(t.revoke.preview, { key: override.key, before: state })}
      onSubmit={(reason) => revokeOverrideAction({ targetTenantId: tenantId, key: override.key, reason })}
    />
  );
}

export function ReconcileDialog({ tenantId }: { tenantId: string }) {
  return (
    <ActionDialog
      triggerLabel={t.reconcile.open}
      title={t.reconcile.title}
      description={t.reconcile.body}
      submitLabel={t.reconcile.submit}
      dataAttr="reconcile-dialog"
      onSubmit={(reason) => requestReconcileAction({ targetTenantId: tenantId, reason })}
    />
  );
}

export function ResetMemberMfaDialog({ tenantId, userId, name }: { tenantId: string; userId: string; name: string }) {
  const [typed, setTyped] = useState("");
  return (
    <ActionDialog
      triggerLabel={t.reset_mfa.open}
      triggerAriaLabel={fill(t.reset_mfa.open_label, { name })}
      triggerVariant="danger-quiet"
      title={t.reset_mfa.title}
      description={fill(t.reset_mfa.body, { name })}
      submitLabel={t.reset_mfa.submit}
      submitVariant="danger"
      ready={typed.trim() === name.trim()}
      onOpen={() => setTyped("")}
      dataAttr="reset-mfa-dialog"
      onSubmit={(reason) => resetMemberMfaAction({ targetTenantId: tenantId, targetUserId: userId, reason })}
    >
      <Field label={t.reset_mfa.confirm} required>
        <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
      </Field>
    </ActionDialog>
  );
}

/** CLQ-16: the clinic's monthly appointment-reminder limit (1..100000), with the reason and a before/after preview. */
export function SetReminderLimitDialog({ tenantId, monthlyLimit }: { tenantId: string; monthlyLimit: number }) {
  const r = t.reminders.set_limit;
  const [value, setValue] = useState(String(monthlyLimit));
  const n = intOrNull(value);
  const valid = n !== null && n >= 1 && n <= 100_000;
  return (
    <ActionDialog
      triggerLabel={r.open}
      title={r.title}
      description={r.body}
      submitLabel={r.submit}
      ready={valid}
      onOpen={() => setValue(String(monthlyLimit))}
      dataAttr="set-reminder-limit-dialog"
      preview={fill(r.preview, { before: String(monthlyLimit), after: valid ? String(n) : en.platform.action.none })}
      onSubmit={(reason) => setReminderLimitAction({ targetTenantId: tenantId, limit: n, reason })}
    >
      <Field label={r.field} hint={r.hint} required>
        <Input kind="numeric" value={value} onChange={(e) => setValue(e.target.value)} maxLength={6} />
      </Field>
    </ActionDialog>
  );
}

/** CLQ-16: extra appointment reminders for the clinic's current calendar month only (1..10000), with the reason and a preview. */
export function AddReminderCreditsDialog({ tenantId, limit }: { tenantId: string; limit: number }) {
  const r = t.reminders.add_credits;
  const [value, setValue] = useState("");
  const n = intOrNull(value);
  const valid = n !== null && n >= 1 && n <= 10_000;
  return (
    <ActionDialog
      triggerLabel={r.open}
      title={r.title}
      description={r.body}
      submitLabel={r.submit}
      ready={valid}
      onOpen={() => setValue("")}
      dataAttr="add-reminder-credits-dialog"
      preview={fill(r.preview, { before: String(limit), after: valid ? String(limit + n) : en.platform.action.none })}
      onSubmit={(reason) => addReminderCreditsAction({ targetTenantId: tenantId, extra: n, reason })}
    >
      <Field label={r.field} hint={r.hint} required>
        <Input kind="numeric" value={value} onChange={(e) => setValue(e.target.value)} maxLength={5} />
      </Field>
    </ActionDialog>
  );
}
