"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { ActionDialog } from "./action-dialog";
import {
  applyCouponToTenantAction,
  createCouponAction,
  generateCodesAction,
  refundPaymentAction,
  registerProviderOfferAction,
  revokeRedemptionAction,
  setCouponStatusAction,
} from "./actions";

/**
 * V2-13c 13C-05 (SUB-COUPON-06; SUB §14.3, §14.7): the Coupons screen's forms and the Refund and "Apply code" dialogs of the clinic
 * page. Every write is a platform.* RPC under the admin's session (actor rule, aal2, audit). Generated codes are shown once, here, with
 * a CSV download made in the browser; no read ever lists them again.
 */
const intOrNull = (text: string): number | null => (/^\d{1,9}$/.test(text.trim()) ? Number(text.trim()) : null);
const rupeesToPaise = (text: string): number | null => (/^\d{1,7}(\.\d{1,2})?$/.test(text.trim()) ? Math.round(Number(text.trim()) * 100) : null);
const isDay = (text: string) => /^\d{4}-\d{2}-\d{2}$/.test(text);

export function CreateCouponForm() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [kind, setKind] = useState("uat");
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("uat");
  const [validTo, setValidTo] = useState("");
  const [freeUntil, setFreeUntil] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    start(async () => {
      setError(null);
      const num = intOrNull(value);
      const res = await createCouponAction({
        name,
        purpose,
        kind,
        validTo,
        ...(kind === "uat" ? { freeUntil } : {}),
        ...(kind === "percent" && num !== null ? { percentBp: num * 100 } : {}),
        ...(kind === "amount" ? { amountOffPaise: rupeesToPaise(value) ?? undefined } : {}),
        ...(kind === "free_cycles" && num !== null ? { freeCycles: num } : {}),
        ...(kind === "trial_extension" && num !== null ? { trialExtraDays: num } : {}),
      });
      if (!res.ok) return setError(res.message);
      router.push(`/platform/coupons/${res.couponId}`);
    });
  };
  const valueLabel: Record<string, string> = {
    percent: "Percent off",
    amount: "Amount off (₹, before GST)",
    free_cycles: "Free months (1-12)",
    trial_extension: "Extra trial days (1-90)",
  };
  return (
    <form onSubmit={submit} className="grid max-w-xl gap-3 rounded-lg border border-border bg-surface p-4" data-create-coupon>
      <h2 className="text-title-3 font-semibold">New campaign</h2>
      <Field label="Name" required>
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
      </Field>
      <Field label="Kind" required>
        <NativeSelect value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="uat">UAT (free until a date)</option>
          <option value="trial_extension">Trial extension</option>
          <option value="free_cycles">Free months</option>
          <option value="percent">Percent off</option>
          <option value="amount">Amount off</option>
        </NativeSelect>
      </Field>
      <Field label="Purpose" required>
        <NativeSelect value={purpose} onChange={(e) => setPurpose(e.target.value)}>
          <option value="uat">UAT</option>
          <option value="marketing">Marketing</option>
          <option value="goodwill">Goodwill</option>
          <option value="partner">Partner</option>
        </NativeSelect>
      </Field>
      {kind !== "uat" ? (
        <Field label={valueLabel[kind] ?? "Value"} required>
          <Input value={value} onChange={(e) => setValue(e.target.value)} maxLength={10} />
        </Field>
      ) : null}
      <Field label="Codes can be redeemed until (IST)" required>
        <Input type="date" value={validTo} onChange={(e) => setValidTo(e.target.value)} />
      </Field>
      {kind === "uat" ? (
        <Field label="Free until (IST; on or after the redeem-by date)" required>
          <Input type="date" value={freeUntil} onChange={(e) => setFreeUntil(e.target.value)} />
        </Field>
      ) : null}
      {error ? (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      ) : null}
      <div>
        <Button type="submit" loading={pending} disabled={name.trim().length < 2 || !isDay(validTo) || (kind === "uat" && !isDay(freeUntil))}>
          Create campaign
        </Button>
      </div>
    </form>
  );
}

export function GenerateCodesForm({ couponId, couponName }: { couponId: string; couponName: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [count, setCount] = useState("3");
  const [prefix, setPrefix] = useState("");
  const [emails, setEmails] = useState("");
  const [singleUse, setSingleUse] = useState(true);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [assigned, setAssigned] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const emailList = emails
    .split(/[\s,;]+/)
    .map((e) => e.trim())
    .filter(Boolean);
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    start(async () => {
      setError(null);
      const res = await generateCodesAction({
        couponId,
        count: intOrNull(count),
        prefix: prefix.trim().toUpperCase() || undefined,
        singleUse,
        assignedEmails: emailList.length > 0 ? emailList : undefined,
      });
      if (!res.ok) return setError(res.message);
      setCodes(res.codes);
      setAssigned(emailList);
      router.refresh();
    });
  };
  const download = () => {
    if (!codes) return;
    const rows = [["code", "assigned_email"], ...codes.map((c, i) => [c, assigned[i] ?? ""])];
    // A cell a spreadsheet would run as a formula (=, +, -, @, tab, CR) is prefixed with ' (CSV injection).
    const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
    const csv = rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${couponName.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}-codes.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <form onSubmit={submit} className="grid max-w-xl gap-3 rounded-lg border border-border bg-surface p-4" data-generate-codes>
      <h2 className="text-title-3 font-semibold">Generate codes</h2>
      <p className="text-body-sm text-fg-muted">Codes are shown once. Download them now; they can&apos;t be listed again.</p>
      <Field label="How many" required>
        <Input value={count} onChange={(e) => setCount(e.target.value)} maxLength={3} />
      </Field>
      <Field label="Prefix (optional, letters and digits)">
        <Input value={prefix} onChange={(e) => setPrefix(e.target.value)} maxLength={8} />
      </Field>
      <Field label="Assigned email addresses (optional, one per code)">
        <Textarea value={emails} onChange={(e) => setEmails(e.target.value)} rows={3} />
      </Field>
      <Checkbox label="Each code can be used once" checked={singleUse} onCheckedChange={(v) => setSingleUse(v === true)} />
      {error ? (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      ) : null}
      <div>
        <Button type="submit" variant="secondary" loading={pending} disabled={intOrNull(count) === null}>
          Generate
        </Button>
      </div>
      {codes ? (
        <div className="space-y-2" data-generated-codes>
          <Alert tone="warning" live="status">
            {codes.length} codes generated. They are shown only now.
          </Alert>
          <ul className="grid gap-1 text-body-sm tabular-nums">
            {codes.map((c) => (
              <li key={c} data-generated-code>
                {c}
              </li>
            ))}
          </ul>
          <Button type="button" onClick={download}>
            Download CSV
          </Button>
        </div>
      ) : null}
    </form>
  );
}

export function CouponStatusDialog({ couponId, status }: { couponId: string; status: "active" | "paused" | "archived" }) {
  const label = status === "active" ? "Activate" : status === "paused" ? "Pause" : "Archive";
  return (
    <ActionDialog
      triggerLabel={label}
      triggerVariant="secondary"
      title={`${label} this campaign`}
      submitLabel={label}
      dataAttr={`coupon-status-${status}`}
      onSubmit={(reason) => setCouponStatusAction({ couponId, status, reason })}
    />
  );
}

export function RevokeRedemptionDialog({ couponId, redemptionId, clinicName }: { couponId: string; redemptionId: string; clinicName: string }) {
  return (
    <ActionDialog
      triggerLabel="Revoke"
      triggerAriaLabel={`Revoke the redemption of ${clinicName}`}
      triggerVariant="danger-quiet"
      title={`Revoke the redemption of ${clinicName}`}
      submitLabel="Revoke"
      submitVariant="danger"
      dataAttr="revoke-redemption"
      onSubmit={(reason) => revokeRedemptionAction({ couponId, redemptionId, reason })}
    />
  );
}

export function RegisterOfferDialog({ couponId, prices }: { couponId: string; prices: Array<{ id: string; label: string }> }) {
  const [priceId, setPriceId] = useState(prices[0]?.id ?? "");
  const [supply, setSupply] = useState("intra");
  const [offerId, setOfferId] = useState("");
  const [amount, setAmount] = useState("");
  const [redemption, setRedemption] = useState("single_use");
  const [cycles, setCycles] = useState("");
  const paise = rupeesToPaise(amount);
  return (
    <ActionDialog
      triggerLabel="Register provider offer"
      triggerVariant="secondary"
      title="Register a provider offer"
      description="The offer created in the Razorpay Dashboard for this price and supply type (intra-state or inter-state GST)."
      submitLabel="Register"
      withReason={false}
      ready={priceId !== "" && /^[A-Za-z0-9_]{1,64}$/.test(offerId) && paise !== null}
      dataAttr="register-offer"
      onSubmit={() =>
        registerProviderOfferAction({
          couponId,
          planPriceId: priceId,
          supplyType: supply,
          providerOfferId: offerId,
          offerAmountPaise: paise,
          redemptionType: redemption,
          cycles: redemption === "limited_cycles" ? (intOrNull(cycles) ?? undefined) : undefined,
        })
      }
    >
      <Field label="Price" required>
        <NativeSelect value={priceId} onChange={(e) => setPriceId(e.target.value)}>
          {prices.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Supply type" required>
        <NativeSelect value={supply} onChange={(e) => setSupply(e.target.value)}>
          <option value="intra">Intra-state (CGST + SGST)</option>
          <option value="inter">Inter-state (IGST)</option>
        </NativeSelect>
      </Field>
      <Field label="Provider offer id" required>
        <Input value={offerId} onChange={(e) => setOfferId(e.target.value)} maxLength={64} />
      </Field>
      <Field label="Offer amount (₹, as in the Dashboard)" required>
        <Input value={amount} onChange={(e) => setAmount(e.target.value)} maxLength={10} />
      </Field>
      <Field label="Redemption type" required>
        <NativeSelect value={redemption} onChange={(e) => setRedemption(e.target.value)}>
          <option value="single_use">Single use</option>
          <option value="limited_cycles">Limited cycles</option>
          <option value="forever">Forever</option>
        </NativeSelect>
      </Field>
      {redemption === "limited_cycles" ? (
        <Field label="Cycles" required>
          <Input value={cycles} onChange={(e) => setCycles(e.target.value)} maxLength={3} />
        </Field>
      ) : null}
    </ActionDialog>
  );
}

export function ApplyCouponDialog({ tenantId }: { tenantId: string }) {
  const [code, setCode] = useState("");
  return (
    <ActionDialog
      triggerLabel="Apply a code"
      triggerVariant="secondary"
      title="Apply a code to this clinic"
      description="The owner is asked to re-confirm the AutoPay with the code's terms; nothing changes until they do."
      submitLabel="Apply"
      ready={code.trim().length >= 3}
      onOpen={() => setCode("")}
      dataAttr="apply-coupon"
      onSubmit={(reason) => applyCouponToTenantAction({ targetTenantId: tenantId, code, reason })}
    >
      <Field label="Code" required>
        <Input value={code} onChange={(e) => setCode(e.target.value)} maxLength={40} autoComplete="off" />
      </Field>
    </ActionDialog>
  );
}

export function RefundDialog({
  tenantId,
  paymentId,
  refundablePaise,
  label,
}: {
  tenantId: string;
  paymentId: string;
  refundablePaise: number;
  /** "Refund ₹1,768.82 of 3 Dec 2026": names the payment. */
  label: string;
}) {
  const [amount, setAmount] = useState((refundablePaise / 100).toFixed(2));
  const [speed, setSpeed] = useState("normal");
  const [reasonCode, setReasonCode] = useState("uat_tester");
  const [totp, setTotp] = useState("");
  // One request id per opening of the dialog: a double click or a retried submit refunds once (platform.refund_payment_once).
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const paise = rupeesToPaise(amount);
  return (
    <ActionDialog
      triggerLabel={label}
      triggerVariant="danger-quiet"
      title="Refund this payment"
      description="A GST credit note is issued when the provider confirms the refund. Enter a code from your authenticator to confirm."
      submitLabel="Refund"
      submitVariant="danger"
      ready={paise !== null && paise >= 1 && paise <= refundablePaise && /^\d{6}$/.test(totp)}
      onOpen={() => {
        setAmount((refundablePaise / 100).toFixed(2));
        setTotp("");
        setRequestId(crypto.randomUUID());
      }}
      dataAttr="refund-dialog"
      onSubmit={(reason) =>
        refundPaymentAction({ targetTenantId: tenantId, paymentId, amountPaise: paise, speed, reasonCode, reason, totpCode: totp, requestId })
      }
    >
      <Field label="Amount (₹)" required>
        <Input value={amount} onChange={(e) => setAmount(e.target.value)} maxLength={10} />
      </Field>
      <Field label="Speed" required>
        <NativeSelect value={speed} onChange={(e) => setSpeed(e.target.value)}>
          <option value="normal">Normal (5-7 working days)</option>
          <option value="optimum">Instant where possible</option>
        </NativeSelect>
      </Field>
      <Field label="Category" required>
        <NativeSelect value={reasonCode} onChange={(e) => setReasonCode(e.target.value)}>
          <option value="uat_tester">UAT tester</option>
          <option value="double_debit">Double debit</option>
          <option value="goodwill">Goodwill</option>
          <option value="other">Other</option>
        </NativeSelect>
      </Field>
      <Field label="Authenticator code" required>
        <Input inputMode="numeric" autoComplete="one-time-code" value={totp} onChange={(e) => setTotp(e.target.value)} maxLength={6} />
      </Field>
    </ActionDialog>
  );
}
