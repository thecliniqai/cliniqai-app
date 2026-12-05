"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ChipGroup } from "@/components/ui/chip-group";
import { Field } from "@/components/ui/field";
import { MoneyInput } from "@/components/ui/money-input";
import { Skeleton } from "@/components/ui/skeleton";
import { SaveStatus } from "@/components/clinical/save-status";
import {
  ResponsiveSheet,
  ResponsiveSheetBody,
  ResponsiveSheetContent,
  ResponsiveSheetHeader,
} from "@/components/ui/responsive-sheet";
import { cancelInvoice, getInvoiceSheet, refundPayment, voidInvoice, type InvoiceCorrectionValue } from "@/features/billing/actions";
import { CORRECTION_REASON_LABELS, CORRECTION_REASONS, type CorrectionReason, type InvoiceSheet as InvoiceSheetData, type PaymentMethod } from "@/features/billing/schema";
import { saveStatusProps } from "@/lib/commands/save-state";
import { isRowChanged } from "@/lib/errors/row-changed";
import { formatINR, fromPaise, toPaise } from "@/lib/money";
import { queryKeys } from "@/lib/query/keys";
import { useConfirmedCommand } from "@/lib/query/mutations";

/**
 * The invoice sheet (V2-10 10-04; D-3, D-5): one bill's lines, payments, refunds and balance, and the three corrections the caller's role may make. Opened
 * from the Today row's bill chip (the collections register opens it too, 10-05). One read when it opens (`getInvoiceSheet`, `public.invoice_sheet`), held in
 * `[tenant, "invoice-sheet", invoice]` and dropped when it closes (billing is a changed-elsewhere domain, D-14: no live re-read).
 *
 * - Cancel bill: nothing collected net (`billing:collect`: the desk);
 * - Refund: part of what is held, by a method that collected it and never more than that method holds (`billing:refund`: owner, admin);
 * - Void bill: everything still held is refunded, each method's share by that method (10-06, L-2), then the bill is void (`billing:refund`).
 * Each needs a reason (closed codes). Every correction is a confirmed save (`useConfirmedCommand`, 09E-08): a pending state only, the command's answer applied
 * with `setQueryData`; `ROW_CHANGED` (or a bill that moved under the sheet) shows the fixed text and the bill is read again. The database decides every
 * rule; the buttons here only hide what the role cannot do.
 */
export interface InvoiceSheetProps {
  tenantId: string;
  invoiceId: string | null;
  /** The patient's name, for the header (the read carries no patient field). */
  title?: string;
  onOpenChange: (open: boolean) => void;
  /** The role holds `billing:collect` (Cancel bill). */
  canCollect: boolean;
  /** The role holds `billing:refund` (Refund, Void bill). */
  canRefund: boolean;
  /**
   * Called after a correction is confirmed, so the screen that opened the sheet shows the caller's own write at once (Today passes
   * `live.refreshNow`, as the checkout drawer does) instead of waiting for the Realtime billing signal, which can arrive late.
   */
  onCorrected?: () => void;
}

type Action = "cancel" | "refund" | "void";

interface Correction {
  action: Action;
  invoiceId: string;
  expectedVersion: number;
  reason: CorrectionReason;
  amountPaise?: number;
  method?: PaymentMethod | null;
}

const METHOD_LABELS: Record<PaymentMethod, string> = { cash: "Cash", upi: "UPI", card: "Card" };
const STATUS_LABELS: Record<InvoiceSheetData["invoice"]["status"], string> = {
  draft: "Draft",
  issued: "Issued",
  paid: "Paid",
  cancelled: "Cancelled",
  void: "Void",
};
const BILL_MOVED = new Set([
  "ROW_CHANGED",
  "INVOICE_HAS_PAYMENTS",
  "REFUND_EXCEEDS_PAID",
  "REFUND_METHOD_EXCEEDS_COLLECTED",
  "INVOICE_NOT_REFUNDABLE",
  "INVOICE_NOT_FOUND",
]);
const METHODS: readonly PaymentMethod[] = ["cash", "upi", "card"];

/**
 * What each method still holds on the bill (V2-10 10-06, L-2, as `private.invoice_method_held`): its payments minus its refunds, in paise. A refund by a
 * method is capped at this; a void refunds each method's money by that method, in the order cash, UPI, card, together exactly the net paid.
 */
export function heldByMethod(data: Pick<InvoiceSheetData, "payments" | "refunds">): Record<PaymentMethod, number> {
  const held: Record<PaymentMethod, number> = { cash: 0, upi: 0, card: 0 };
  for (const p of data.payments) held[p.method] += p.amountPaise;
  for (const r of data.refunds) held[r.method] -= r.amountPaise;
  return held;
}

/** The refund rows a void writes (the database's split: each method's money by that method, capped at the net paid). */
export function voidSplit(data: Pick<InvoiceSheetData, "payments" | "refunds">, netPaidPaise: number): Array<{ method: PaymentMethod; amountPaise: number }> {
  const held = heldByMethod(data);
  const out: Array<{ method: PaymentMethod; amountPaise: number }> = [];
  let left = netPaidPaise;
  for (const method of METHODS) {
    if (left <= 0) break;
    if (held[method] <= 0) continue;
    const part = Math.min(held[method], left);
    out.push({ method, amountPaise: part });
    left -= part;
  }
  return out;
}

/** The sheet after a correction's answer: the money and status from the command, the refund row it wrote (no read-back). */
function withCorrection(old: InvoiceSheetData | undefined, value: InvoiceCorrectionValue, sent: Correction): InvoiceSheetData | undefined {
  if (!old) return old;
  const recordedAt = new Date().toISOString();
  // A void writes one row per method that held money (10-06, L-2); the first carries the answered id.
  const written =
    !value.refundId || value.refundAmount <= 0
      ? []
      : sent.action === "void"
        ? voidSplit(old, old.invoice.netPaidPaise).map((part, i) => ({
            id: i === 0 ? value.refundId! : `${value.refundId}-${part.method}`,
            amountPaise: part.amountPaise,
            method: part.method,
            reason: sent.reason,
            kind: "void" as const,
            recordedAt,
          }))
        : [
            {
              id: value.refundId,
              amountPaise: toPaise(value.refundAmount),
              method: (sent.method ?? "cash") as PaymentMethod,
              reason: sent.reason,
              kind: "refund" as const,
              recordedAt,
            },
          ];
  const refunds = written.length > 0 ? [...old.refunds, ...written] : old.refunds;
  return {
    ...old,
    invoice: {
      ...old.invoice,
      status: value.status,
      totalPaise: toPaise(value.totalAmount),
      paidPaise: toPaise(value.paidTotal),
      refundedPaise: toPaise(value.refundedTotal),
      netPaidPaise: toPaise(value.netPaid),
      balancePaise: toPaise(value.balanceDue),
      rowVersion: value.rowVersion,
    },
    refunds,
  };
}

function Row({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: "danger" }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className={strong ? "font-semibold text-fg" : "text-fg-secondary"}>{label}</dt>
      <dd className={(strong ? "font-semibold " : "") + (tone === "danger" ? "text-danger-fg " : "text-fg ") + "tabular-nums"}>{value}</dd>
    </div>
  );
}

function Body({ tenantId, invoiceId, canCollect, canRefund, onCorrected }: Omit<InvoiceSheetProps, "invoiceId" | "onOpenChange"> & { invoiceId: string }) {
  const key = queryKeys.invoiceSheet(tenantId, invoiceId);
  const { data, isLoading, refetch } = useQuery({
    queryKey: key,
    queryFn: async () => {
      const result = await getInvoiceSheet(invoiceId);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const [action, setAction] = useState<Action | null>(null);
  const [reason, setReason] = useState<CorrectionReason | "">("");
  const [amount, setAmount] = useState<number | null>(null);
  const [method, setMethod] = useState<PaymentMethod | "">("");
  const [message, setMessage] = useState<{ tone: "danger" | "success"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const correction = useConfirmedCommand<Correction, InvoiceCorrectionValue>({
    call: (c, clientRequestId) => {
      const base = { invoice_id: c.invoiceId, reason: c.reason, expected_version: c.expectedVersion, client_request_id: clientRequestId };
      if (c.action === "cancel") return cancelInvoice(base);
      if (c.action === "refund") return refundPayment({ ...base, amount: fromPaise(c.amountPaise ?? 0), payment_method: (c.method ?? "cash") as PaymentMethod });
      return voidInvoice(base);
    },
    keyOf: (c) => JSON.stringify(c),
    onValue: (value, sent, qc) => {
      qc.setQueryData<InvoiceSheetData>(key, (old) => withCorrection(old, value, sent));
      onCorrected?.();
      setAction(null);
      setReason("");
      setAmount(null);
      setMethod("");
      setMessage({
        tone: "success",
        text:
          sent.action === "cancel"
            ? "The bill was cancelled. The visit can be billed again."
            : sent.action === "void"
              ? "The bill was voided."
              : `${formatINR(toPaise(value.refundAmount))} was refunded.`,
      });
    },
    onFailure: (failure) => {
      setMessage({ tone: "danger", text: failure.message || "The bill could not be corrected." });
      if (isRowChanged(failure) || (failure.reason && BILL_MOVED.has(failure.reason))) {
        void refetch().then((r) => {
          if (r.error) setLoadError("The bill could not be loaded. Try again.");
        });
      }
    },
  });

  if (isLoading) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex flex-col gap-3">
        <Alert tone="danger">{loadError ?? "The bill could not be loaded. Try again."}</Alert>
        <Button type="button" variant="secondary" onClick={() => void refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  const inv = data.invoice;
  const open = inv.status === "issued" || inv.status === "paid" || inv.status === "draft";
  const mayCancel = open && canCollect && inv.netPaidPaise === 0;
  const mayRefund = open && canRefund && inv.netPaidPaise > 0;
  const mayVoid = open && canRefund;
  // 10-06 (L-2): money goes back the way it came. A refund is by one of the methods that still hold money, capped at that method's share; a void
  // refunds each method's share by that method (no choice to make).
  const held = heldByMethod(data);
  const refundMethods = METHODS.filter((m) => held[m] > 0);
  const needsMethod = action === "refund";
  const refundCap = method === "" ? inv.netPaidPaise : Math.min(inv.netPaidPaise, held[method]);
  const amountOk = action !== "refund" || (amount !== null && amount > 0 && amount <= refundCap);
  const ready = action !== null && reason !== "" && amountOk && (!needsMethod || method !== "");
  const split = voidSplit(data, inv.netPaidPaise);

  const submit = () => {
    if (!ready || action === null || !reason) return;
    setMessage(null);
    void correction.run({
      action,
      invoiceId: inv.id,
      expectedVersion: inv.rowVersion,
      reason,
      ...(action === "refund" ? { amountPaise: amount ?? 0 } : {}),
      method: needsMethod ? (method as PaymentMethod) : null,
    });
  };
  const choose = (next: Action) => {
    setAction(action === next ? null : next);
    setMessage(null);
  };
  const confirmLabel =
    action === "cancel" ? "Cancel bill" : action === "void" ? "Void bill" : amount ? `Refund ${formatINR(amount)}` : "Refund";

  return (
    <div className="flex flex-col gap-4" data-invoice-status={inv.status}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-body-sm text-fg-secondary">
          {inv.invoiceNumber}
        </p>
        <span
          data-invoice-stamp={inv.status}
          className={
            "inline-flex h-pill items-center rounded-pill px-2 text-caption font-semibold " +
            (inv.status === "void" || inv.status === "cancelled"
              ? "bg-danger-bg text-danger-fg"
              : inv.status === "paid"
                ? "bg-success-bg text-success-fg"
                : "bg-warning-bg text-warning-fg")
          }
        >
          {STATUS_LABELS[inv.status]}
        </span>
      </div>

      <section aria-labelledby="invoice-sheet-lines">
        <h3 id="invoice-sheet-lines" className="mb-1.5 text-label font-semibold text-fg">
          Charges
        </h3>
        <ul className="flex flex-col gap-1 text-body-sm">
          {data.items.map((it) => (
            <li key={it.id} className="flex items-baseline justify-between gap-3">
              <span className="text-fg">
                {it.description}
                {it.quantity > 1 && <span className="text-fg-muted"> × {it.quantity}</span>}
              </span>
              <span className="text-fg tabular-nums">{formatINR(it.totalPaise)}</span>
            </li>
          ))}
        </ul>
      </section>

      <dl className="flex flex-col gap-1 border-t border-border pt-2 text-body-sm" data-invoice-totals="">
        {inv.discountPaise > 0 && <Row label="Discount" value={formatINR(-inv.discountPaise)} />}
        <Row label="Total" value={formatINR(inv.totalPaise)} strong />
        <Row label="Paid" value={formatINR(inv.paidPaise)} />
        {inv.refundedPaise > 0 && <Row label="Refunded" value={formatINR(-inv.refundedPaise)} tone="danger" />}
        <Row label="Balance" value={formatINR(inv.balancePaise)} strong />
      </dl>

      {data.payments.length > 0 && (
        <section aria-labelledby="invoice-sheet-payments">
          <h3 id="invoice-sheet-payments" className="mb-1.5 text-label font-semibold text-fg">
            Payments
          </h3>
          <ul className="flex flex-col gap-1 text-body-sm">
            {data.payments.map((p) => (
              <li key={p.id} className="flex items-baseline justify-between gap-3">
                <span className="text-fg-secondary">
                  {METHOD_LABELS[p.method]}
                </span>
                <span className="text-fg tabular-nums">{formatINR(p.amountPaise)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data.refunds.length > 0 && (
        <section aria-labelledby="invoice-sheet-refunds">
          <h3 id="invoice-sheet-refunds" className="mb-1.5 text-label font-semibold text-fg">
            Refunds
          </h3>
          <ul className="flex flex-col gap-1 text-body-sm" data-invoice-refunds="">
            {data.refunds.map((r) => (
              <li key={r.id} className="flex items-baseline justify-between gap-3">
                <span className="text-fg-secondary">
                  {r.kind === "void" ? "Void" : "Refund"} · {METHOD_LABELS[r.method]} · {CORRECTION_REASON_LABELS[r.reason]}
                </span>
                <span className="text-danger-fg tabular-nums">{formatINR(-r.amountPaise)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {message && (
        <Alert tone={message.tone} live={message.tone === "success" ? "status" : "alert"}>
          {message.text}
        </Alert>
      )}

      {(mayCancel || mayRefund || mayVoid) && (
        <div className="flex flex-wrap gap-2" role="group" aria-label="Correct this bill">
          {mayCancel && (
            <Button type="button" size="sm" variant={action === "cancel" ? "primary" : "secondary"} aria-pressed={action === "cancel"} onClick={() => choose("cancel")}>
              Cancel bill…
            </Button>
          )}
          {mayRefund && (
            <Button type="button" size="sm" variant={action === "refund" ? "primary" : "secondary"} aria-pressed={action === "refund"} onClick={() => choose("refund")}>
              Refund…
            </Button>
          )}
          {mayVoid && (
            <Button type="button" size="sm" variant={action === "void" ? "danger" : "danger-quiet"} aria-pressed={action === "void"} onClick={() => choose("void")}>
              Void bill…
            </Button>
          )}
        </div>
      )}

      {action !== null && (
        <form
          className="flex flex-col gap-3 rounded-md border border-border p-3"
          data-correction-form={action}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <p className="text-body-sm text-fg-secondary">
            {action === "cancel"
              ? "Nothing was collected on this bill. Cancelling it keeps its number; the visit can be billed again."
              : action === "void"
                ? inv.netPaidPaise > 0
                  ? `${formatINR(inv.netPaidPaise)} still held on this bill goes back to the patient (${split
                      .map((part) => `${METHOD_LABELS[part.method]} ${formatINR(part.amountPaise)}`)
                      .join(", ")}), then the bill is void.`
                  : "Nothing is held on this bill. Voiding it keeps its number; the visit can be billed again."
                : `Up to ${formatINR(inv.netPaidPaise)} can be refunded.`}
          </p>
          {action === "refund" && (
            <Field
              label="Amount to refund"
              required
              hint={method === "" ? `At most ${formatINR(inv.netPaidPaise)}` : `At most ${formatINR(refundCap)} by ${METHOD_LABELS[method]}`}
            >
              <MoneyInput
                value={amount}
                onValueChange={setAmount}
                maxPaise={refundCap}
                overMaxMessage={method === "" ? "More than can be refunded" : `More than was collected by ${METHOD_LABELS[method]}`}
              />
            </Field>
          )}
          {needsMethod && (
            <div className="flex flex-col gap-1.5">
              <span id="invoice-sheet-method" className="text-label font-medium text-fg-secondary">
                How the money goes back
              </span>
              <ChipGroup
                type="single"
                aria-labelledby="invoice-sheet-method"
                value={method}
                onValueChange={(v) => setMethod((v as PaymentMethod) || "")}
                items={refundMethods.map((m) => ({ value: m, label: METHOD_LABELS[m] }))}
              />
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <span id="invoice-sheet-reason" className="text-label font-medium text-fg-secondary">
              Reason (required)
            </span>
            <ChipGroup
              type="single"
              aria-labelledby="invoice-sheet-reason"
              value={reason}
              onValueChange={(v) => setReason((v as CorrectionReason) || "")}
              items={CORRECTION_REASONS.map((r) => ({ value: r, label: CORRECTION_REASON_LABELS[r] }))}
            />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <SaveStatus {...saveStatusProps(correction.command)} className="me-auto" />
            <Button type="button" variant="ghost" onClick={() => setAction(null)} disabled={correction.pending}>
              Back
            </Button>
            <Button
              type="submit"
              variant={action === "refund" ? "primary" : "danger"}
              requiresNetwork
              loading={correction.pending}
              disabled={!ready}
              data-correction-confirm={action}
            >
              {confirmLabel}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

export function InvoiceSheet(props: InvoiceSheetProps) {
  const { invoiceId, onOpenChange, title } = props;
  return (
    <ResponsiveSheet open={invoiceId !== null} onOpenChange={onOpenChange}>
      <ResponsiveSheetContent data-invoice-sheet="" aria-describedby={undefined}>
        <ResponsiveSheetHeader title={title ? `Bill · ${title}` : "Bill"} />
        <ResponsiveSheetBody>{invoiceId && <Body key={invoiceId} {...props} invoiceId={invoiceId} />}</ResponsiveSheetBody>
      </ResponsiveSheetContent>
    </ResponsiveSheet>
  );
}
