"use client";

import React, { useState, useEffect, useTransition } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createInvoice,
  collectPayment,
  getVisitBillingDetails,
  addInvoiceItem,
  removeInvoiceItem,
  setInvoiceDiscount,
  shareReceiptViaWhatsApp,
  GetVisitBillingResult,
  type InvoiceLinesValue,
} from "@/features/billing/actions";
import { completeVisit } from "@/features/queue/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import {
  X,
  CreditCard,
  Banknote,
  QrCode,
  CheckCircle2,
  AlertCircle,
  Plus,
  Trash2,
  Printer,
  IndianRupee,
  Receipt,
  Share2,
  Loader2,
  User,
  Stethoscope,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { reportClientError } from "@/lib/log/client";
import { isOutcomeUnknownCode, useCommand } from "@/lib/commands/use-command";
import { useConfirmedCall, useConfirmedCommand } from "@/lib/query/mutations";
import { queryKeys } from "@/lib/query/keys";
import type { InvoiceItem } from "@/lib/db/types";
import { invoiceItemFieldErrors } from "@/features/billing/schema";
import { useRowChanged } from "@/lib/live/use-row-changed";
import { isRowChanged } from "@/lib/errors/row-changed";
import { saveStatusProps } from "@/lib/commands/save-state";
import { formatINR, fromPaise, toPaise } from "@/lib/money";
import { MoneyInput } from "@/components/ui/money-input";
import { ChipGroup } from "@/components/ui/chip-group";
import { SaveStatus } from "@/components/clinical/save-status";

/** A rupee amount as the drawer shows it (lib/money, V2-10 10-02): `₹1,25,000`, `₹499.50`. */
const inr = (rupees: number): string => formatINR(toPaise(rupees));

/**
 * What the drawer needs of a visit (V2-08 08-03b: the v1 queue card's `QueueItem` left with that screen). Today's To-bill row
 * builds it with `toCheckoutTarget` (`components/today/checkout-target.ts`).
 */
export interface CheckoutTarget {
  /** `rowVersion`: the visit's `row_version` the board shows (09E-07, R-19); the desk completion sends it. */
  visit: { id: string; status: string; rowVersion: number };
  patient: { id: string; full_name: string; sex?: string | null; age?: number | null; phone?: string | null };
  queueToken?: { token_number: number } | null;
  doctorName?: string | null;
}

interface CheckoutDrawerProps {
  /** The active clinic (the drawer's query key starts with it, 09E R-14). */
  tenantId: string;
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  queueItem: CheckoutTarget | null;
}

const QUICK_SERVICES = [
  { description: "ECG Test", fee: 300 },
  { description: "Wound Dressing", fee: 150 },
  { description: "Nebulization", fee: 200 },
  { description: "Injection Administration", fee: 100 },
  { description: "Blood Sugar (GRBS)", fee: 80 },
];

/**
 * A line change on the drawer's invoice (V2-10 10-03): what the command needs, with the invoice and the version the drawer shows when the person pressed.
 */
type LineChange =
  | { kind: "add"; invoiceId: string; expectedVersion: number; description: string; unitPrice: number }
  | { kind: "remove"; invoiceId: string; expectedVersion: number; itemId: string }
  | { kind: "discount"; invoiceId: string; expectedVersion: number; discount: number };

/** The command's answer applied to the drawer's bill (no read-back): the header and totals from the database, the line added or removed. */
function withLineChange(old: GetVisitBillingResult | undefined, value: InvoiceLinesValue, change: LineChange): GetVisitBillingResult | undefined {
  if (!old || !old.success || !old.invoice || old.invoice.id !== value.invoiceId) return old;
  let items = old.items;
  if (change.kind === "add" && value.item) {
    const added: InvoiceItem = {
      id: value.item.id,
      tenant_id: old.invoice.tenant_id,
      invoice_id: value.invoiceId,
      item_type: value.item.itemType ?? "procedure",
      description: change.description,
      unit_price: value.item.unitPrice ?? change.unitPrice,
      quantity: value.item.quantity ?? 1,
      total_price: value.item.totalPrice ?? change.unitPrice,
      created_at: new Date().toISOString(),
    } as InvoiceItem;
    items = [...items.filter((i) => i.id !== added.id), added];
  } else if (change.kind === "remove") {
    items = items.filter((i) => i.id !== change.itemId);
  }
  return {
    ...old,
    items,
    totalPaid: value.paidTotal,
    balanceDue: value.balanceDue,
    invoice: {
      ...old.invoice,
      subtotal: value.subtotal,
      discount: value.discount,
      tax: value.tax,
      total_amount: value.totalAmount,
      status: value.status as typeof old.invoice.status,
      row_version: value.rowVersion,
    },
  };
}

export function CheckoutDrawer({
  tenantId,
  isOpen,
  onClose,
  onSuccess,
  queueItem,
}: CheckoutDrawerProps) {
  const [isPending, startTransition] = useTransition();
  const queryClient = useQueryClient();
  // V2-10 10-03: the bill lives in the drawer's query (`[tenant, "checkout", visit]`): read when the drawer opens, written from each command's answer
  // (`setQueryData`), dropped when the drawer closes. Never refetched on its own (no focus or reconnect re-read; `billing` is a changed-elsewhere domain, D-14).
  const billingKey = queryKeys.checkout(tenantId, queueItem?.visit.id ?? "");
  const { data: billingQueryData } = useQuery({
    queryKey: billingKey,
    queryFn: () => getVisitBillingDetails(queueItem?.visit.id ?? ""),
    enabled: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const billingData: GetVisitBillingResult | null = billingQueryData ?? null;
  const setBillingData = (next: GetVisitBillingResult) => queryClient.setQueryData(billingKey, next);
  const [loadingBilling, setLoadingBilling] = useState(false);
  // PR 2 review N-3: the bill's details (with the clinic's fee for a new bill) could not be read: nothing can be collected until a re-read succeeds.
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);
  const [isCompleted, setIsCompleted] = useState(false);

  // New Invoice Form state (if no invoice exists in DB yet). V2-10 10-02 (D-11): rupees, starting from the clinic's fee read with the bill; null (the clinic set
  // none) is an empty field the desk fills, never a made-up amount.
  const [consultationFee, setConsultationFee] = useState<number | null>(null);
  const [additionalItems, setAdditionalItems] = useState<
    { description: string; unit_price: number; quantity: number }[]
  >([]);
  const [discount, setDiscount] = useState<number>(0);

  // Add Procedure / Service state (for both new and existing invoices). The fee is rupees from a MoneyInput (null: empty).
  const [procedureDescription, setProcedureDescription] = useState("");
  const [procedureFee, setProcedureFee] = useState<number | null>(null);
  // An issued invoice's discount as the desk is typing it (rupees; null: the invoice's own).
  const [discountDraft, setDiscountDraft] = useState<number | null>(null);

  // Payment Recording state
  const [amountToPay, setAmountToPay] = useState<number>(0);
  // V2-10 10-06 (item 5): an amount or discount that was typed but is not accepted (above the balance, not an amount) is never read as ₹0: the field keeps
  // it, marked, with its reason, and Collect / Apply stay disabled until it is corrected.
  const [amountInvalid, setAmountInvalid] = useState(false);
  const [discountInvalid, setDiscountInvalid] = useState(false);
  const [discountDraftInvalid, setDiscountDraftInvalid] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "upi" | "card">("cash");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [paymentNotes, setPaymentNotes] = useState("");
  // One client_request_id per checkout submit (V2-07 R-10): created on the first attempt, resent when that attempt is
  // retried after an error (a lost response replays the recorded checkout instead of paying twice), rotated once it
  // succeeds, reset when the drawer opens again or the user changes what is being collected. After a failure whose
  // outcome is unknown (network, timeout, INTERNAL) the id is kept and changing the form does not rotate it until the
  // billing details have been reloaded (V2-07 07-04a F-13): a committed-but-lost payment must not become a second one.
  // 09E-08 (R-11, confirm class): the payment shows a pending state only; the success text comes after the answer.
  const confirmedPayment = useConfirmedCall();
  const { run: runCommand } = confirmedPayment;
  const { reset: resetCommand, settle: settleCommand, startOver: startOverCommand } = confirmedPayment.command;
  const paymentFormRef = React.useRef<HTMLFormElement>(null);
  // PWA-06b: the payment's state (Saving…, Couldn't save · Retry, Offline); Retry sends the same checkout again (the same request id). A stale-invoice refusal
  // offers no Retry: the drawer shows the latest bill first.
  const paymentStatus = {
    ...saveStatusProps(confirmedPayment.command),
    onRetry:
      confirmedPayment.command.saveState === "error" && !isRowChanged(confirmedPayment.command.error)
        ? () => paymentFormRef.current?.requestSubmit()
        : undefined,
  };
  // Desk completion of the visit (its own id per submit: a different command from the invoice and payment above).
  const completeCommand = useCommand();
  const rowChanged = useRowChanged();

  // V2-10 10-03: every change to the invoice's lines or discount is one confirmed command (09E-08): a pending state only, the answer applied with
  // setQueryData; a stale screen (ROW_CHANGED) shows the fixed text and the bill as it is now; a bill with money taken is read-only (INVOICE_LOCKED).
  // The bill as the database has it now (after a refusal): the fixed message stays, the next change carries the new version.
  const reloadBill = async (): Promise<void> => {
    const visitId = queueItem?.visit.id;
    if (!visitId) return;
    try {
      const updated = await getVisitBillingDetails(visitId);
      setBillingData(updated);
      if (updated.success && updated.invoice) setAmountToPay(updated.balanceDue);
    } catch (err: unknown) {
      reportClientError("billing.visit_billing_reload.failed", err);
    }
  };
  const lineCommand = useConfirmedCommand<LineChange, InvoiceLinesValue>({
    call: (change, clientRequestId) => {
      const base = { invoice_id: change.invoiceId, expected_version: change.expectedVersion, client_request_id: clientRequestId };
      if (change.kind === "add") {
        return addInvoiceItem({ ...base, item_type: "procedure", description: change.description, unit_price: change.unitPrice, quantity: 1 });
      }
      if (change.kind === "remove") return removeInvoiceItem({ ...base, item_id: change.itemId });
      return setInvoiceDiscount({ ...base, discount: change.discount });
    },
    keyOf: (change) => JSON.stringify(change),
    onValue: (value, change, qc) => {
      qc.setQueryData<GetVisitBillingResult>(billingKey, (old) => withLineChange(old, value, change));
      setAmountToPay(value.balanceDue);
      if (change.kind === "add") {
        setProcedureDescription("");
        setProcedureFee(null);
      }
      if (change.kind === "discount") setDiscountDraft(null);
    },
    onFailure: (failure) => {
      setError(failure.message || "The bill could not be updated.");
      if (rowChanged(failure) || failure.reason === "INVOICE_LOCKED") void reloadBill();
    },
  });
  const isAddingItem = lineCommand.pending;

  // WhatsApp receipt dispatch state
  const [whatsAppSending, setWhatsAppSending] = useState(false);
  const [whatsAppStatus, setWhatsAppStatus] = useState<string | null>(null);

  const visit = queueItem?.visit;
  const patient = queueItem?.patient;
  const queueToken = queueItem?.queueToken;
  const doctorName = queueItem?.doctorName;

  // Load existing billing details whenever drawer opens
  useEffect(() => {
    if (isOpen && visit?.id) {
      startOverCommand();
      setError(null);
      setSuccessNotice(null);
      setWhatsAppStatus(null);
      setIsCompleted(false);
      setLoadingBilling(true);
      setLoadFailed(false);

      queryClient
        .fetchQuery({ queryKey: queryKeys.checkout(tenantId, visit.id), queryFn: () => getVisitBillingDetails(visit.id), staleTime: 0 })
        .then((res) => {
          if (!res.success) {
            // Never a made-up amount (the old ₹500 default): the drawer says why and offers Try again.
            setLoadFailed(true);
            setError(res.error);
            return;
          }
          if (res.invoice) {
            setAmountToPay(res.balanceDue);
            if (res.balanceDue === 0 && res.invoice.status === "paid") {
              setIsCompleted(true);
            }
          } else {
            // V2-09e 09E-13 (R-13): a new bill starts from the clinic's fee as the database has it now (read with the bill, never held). V2-10 10-02: none set
            // is an empty fee field (no default amount).
            const fee = typeof res.clinicFee === "number" ? res.clinicFee : null;
            setConsultationFee(fee);
            setAmountToPay(fee ?? 0);
          }
        })
        .catch((err) => {
          reportClientError("billing.visit_billing_load.failed", err);
          setLoadFailed(true);
          setError("Failed to load visit billing details.");
        })
        .finally(() => {
          setLoadingBilling(false);
        });
    }
  }, [isOpen, visit?.id, startOverCommand, reloads, queryClient, tenantId]);

  // A changed bill or payment after an error is a new request, not a retry of the failed one.
  useEffect(() => {
    resetCommand();
  }, [resetCommand, amountToPay, paymentMethod, referenceNumber, paymentNotes, consultationFee, additionalItems, discount]);

  const invoice = billingData?.success ? billingData.invoice : null;
  const items = billingData?.success ? billingData.items : [];
  const payments = billingData?.success ? billingData.payments : [];
  const totalPaid = billingData?.success ? billingData.totalPaid : 0;
  const serverBalanceDue = billingData?.success ? billingData.balanceDue : 0;
  // D-11: the fee chips are the clinic's consultation and follow-up fee (read with the bill), never hard-coded amounts.
  const feeChips = billingData?.success
    ? [
        { label: "Consultation", fee: billingData.clinicFee ?? null },
        { label: "Follow-up", fee: billingData.clinicFollowupFee ?? null },
      ]
        .filter((c): c is { label: string; fee: number } => c.fee !== null)
        .filter((c, i, all) => all.findIndex((o) => o.fee === c.fee) === i)
        .map((c) => ({ value: String(c.fee), label: c.label, meta: inr(c.fee) }))
    : [];

  // Calculate totals for new invoice draft
  const draftSubtotal =
    (consultationFee ?? 0) +
    additionalItems.reduce((acc, curr) => acc + curr.unit_price * curr.quantity, 0);
  const draftNetPayable = Math.max(0, draftSubtotal - discount);

  const currentTotalAmount = invoice ? invoice.total_amount : draftNetPayable;
  const balanceDue = invoice ? serverBalanceDue : draftNetPayable;

  // Synchronize amountToPay whenever new invoice draft items or discount change
  useEffect(() => {
    if (!invoice) {
      setAmountToPay(draftNetPayable);
      setAmountInvalid(false);
    }
  }, [invoice, draftNetPayable]);

  if (!isOpen || !visit || !patient) return null;

  // Field errors of the custom charge, shown only for what the user has typed (an untouched row is not an error).
  const chargeFieldErrors = invoiceItemFieldErrors({ description: procedureDescription, unit_price: procedureFee ?? "", quantity: 1 });
  const chargeErrors = {
    description: procedureDescription !== "" ? chargeFieldErrors.description : undefined,
    unit_price: procedureFee !== null ? chargeFieldErrors.unit_price : undefined,
  };

  // Lines lock once money was taken (D-4): the bill is shown read-only; refund or void (10-04) to change it.
  const linesLocked = !!invoice && (invoice.status !== "issued" || payments.length > 0);

  // Handler for adding a charge: a command on an existing invoice, a local line on a new bill's draft.
  const handleAddProcedure = (desc?: string, fee?: number) => {
    const finalDesc = (desc || procedureDescription).trim();
    const finalFee = fee ?? procedureFee ?? 0;
    if (!finalDesc || finalFee <= 0) return;

    if (invoice) {
      if (linesLocked || typeof invoice.row_version !== "number") return;
      setError(null);
      void lineCommand.run({ kind: "add", invoiceId: invoice.id, expectedVersion: invoice.row_version, description: finalDesc, unitPrice: finalFee });
    } else {
      setAdditionalItems((prev) => [...prev, { description: finalDesc, unit_price: finalFee, quantity: 1 }]);
      setProcedureDescription("");
      setProcedureFee(null);
    }
  };

  // Handler for removing a charge.
  const handleRemoveItem = (index: number, existingItemId?: string) => {
    if (existingItemId && invoice) {
      if (linesLocked || typeof invoice.row_version !== "number") return;
      setError(null);
      void lineCommand.run({ kind: "remove", invoiceId: invoice.id, expectedVersion: invoice.row_version, itemId: existingItemId });
    } else {
      setAdditionalItems((prev) => prev.filter((_, i) => i !== index));
    }
  };

  // The issued invoice's discount (set_invoice_discount; never above the charges).
  const handleApplyDiscount = () => {
    if (!invoice || linesLocked || typeof invoice.row_version !== "number" || discountDraft === null) return;
    setError(null);
    void lineCommand.run({ kind: "discount", invoiceId: invoice.id, expectedVersion: invoice.row_version, discount: discountDraft });
  };

  // After a failure whose outcome is unknown the command may have committed: reload what the server holds, show it, and only
  // then let the form issue a new request id (V2-07 07-04a F-13). If the reload itself fails, the id stays and the
  // message tells the user to check before collecting again.
  const reloadAfterUnknownOutcome = async (): Promise<void> => {
    try {
      const updated = await getVisitBillingDetails(visit.id);
      setBillingData(updated);
      if (updated.success && updated.invoice) {
        setAmountToPay(updated.balanceDue);
        if (updated.balanceDue === 0 && updated.invoice.status === "paid") {
          setIsCompleted(true);
          setError(null);
          setSuccessNotice("This payment was recorded before the connection was lost. Nothing more to collect.");
          onSuccess();
        }
      }
      settleCommand();
    } catch (err: unknown) {
      reportClientError("billing.visit_billing_reload.failed", err);
      setError("Could not confirm whether the payment was saved. Close this screen and open it again to check before collecting again.");
    }
  };

  // A payment refused because the invoice moved on (another device added an item, 09E-07, R-19): nothing was written. The drawer shows the latest
  // invoice and its balance, the fixed message stays, and the next attempt carries the new version.
  const showLatestInvoice = reloadBill;

  // Handler for checkout and collecting payment
  const handleCheckoutAndPay = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessNotice(null);

    startTransition(async () => {
      try {
        // The visit's invoice and its payment are one command (V2-07 07-02): nothing persists unless both succeed.
        // The items and discount are used only when the visit has no invoice yet.
        const itemsPayload = invoice
          ? []
          : [
              {
                item_type: "consultation" as const,
                description: "OPD Consultation Fee",
                unit_price: consultationFee ?? 0,
                quantity: 1,
              },
              ...additionalItems.map((item) => ({
                item_type: "procedure" as const,
                description: item.description,
                unit_price: item.unit_price,
                quantity: item.quantity,
              })),
            ];

        if (amountToPay > 0) {
          const res = await runCommand((clientRequestId) =>
            collectPayment({
              visit_id: visit.id,
              patient_id: patient.id,
              items: itemsPayload,
              discount,
              tax: 0,
              amount: amountToPay,
              payment_method: paymentMethod,
              reference_number: referenceNumber.trim() || undefined,
              notes: paymentNotes.trim() || undefined,
              client_request_id: clientRequestId,
              // The invoice as this drawer shows it (read when it opened, and again after each of the user's own item changes); null: it shows none yet (09E-07, R-19).
              expected_invoice_version: invoice?.row_version ?? null,
            })
          );
          if (!res.ok) {
            setError(res.error.message || "Failed to record payment.");
            if (isOutcomeUnknownCode(res.error.code)) await reloadAfterUnknownOutcome();
            else if (rowChanged(res.error)) await showLatestInvoice();
            return;
          }
        } else if (!invoice) {
          // Nothing to collect (a fully discounted bill): the invoice alone, still one command with its real error codes
          // (a locked clinic, a signed-out session or an id mismatch reach the hook, V2-07 07-04a F-10).
          const res = await runCommand((clientRequestId) =>
            createInvoice({
              visit_id: visit.id,
              patient_id: patient.id,
              items: itemsPayload,
              discount,
              tax: 0,
              client_request_id: clientRequestId,
            })
          );
          if (!res.ok) {
            setError(res.error.message || "Failed to generate invoice.");
            if (isOutcomeUnknownCode(res.error.code)) await reloadAfterUnknownOutcome();
            return;
          }
        }

        // 3. Complete queue encounter
        // The completion stamp and the billing read do not depend on each other: they go together (09E-08: the path is one round trip shorter).
        const [queueRes, updated] = await Promise.all([
          completeCommand.run((clientRequestId) => completeVisit(visit.id, clientRequestId, visit.rowVersion)),
          // 4. Reload updated billing details
          getVisitBillingDetails(visit.id),
        ]);
        setBillingData(updated);
        if (!queueRes.ok) {
          // 09E-14a (L5): the payment is recorded but the visit was not marked completed (for one, because the visit changed on another device). Never show the
          // success text: say what is true, keep the drawer open and refresh the board.
          reportClientError("queue.checkout_transition.failed", null);
          setError(`Payment of ${inr(amountToPay)} was recorded, but the visit was not marked completed: ${queueRes.error.message} Check the visit, then mark it completed.`);
          onSuccess();
          return;
        }
        setIsCompleted(true);
        setSuccessNotice(
          `Payment of ${inr(amountToPay)} recorded successfully (${paymentMethod.toUpperCase()}) & Patient visit completed.`
        );
        onSuccess();
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : "Failed to complete checkout.");
      }
    });
  };

  // WhatsApp receipt sender
  const handleShareWhatsApp = async () => {
    const invId = invoice?.id;
    if (!invId) return;

    setWhatsAppSending(true);
    setWhatsAppStatus(null);
    try {
      const res = await shareReceiptViaWhatsApp(invId);
      if (res.success) {
        setWhatsAppStatus(`✓ Digital receipt link dispatched to ${patient.phone || "patient"} via WhatsApp!`);
      } else {
        setWhatsAppStatus(`WhatsApp dispatch failed: ${res.error || "Please verify patient phone number."}`);
      }
    } catch (err: unknown) {
      setWhatsAppStatus(err instanceof Error ? err.message : "Failed to dispatch WhatsApp receipt.");
    } finally {
      setWhatsAppSending(false);
    }
  };

  // Print PDF receipt in new tab
  const handlePrintReceipt = () => {
    const invId = invoice?.id || visit.id;
    window.open(`/api/invoices/${invId}/receipt-pdf`, "_blank");
  };

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-fg/20 backdrop-blur-xs z-40 transition-opacity animate-in fade-in duration-200"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Slide-over Drawer Container */}
      <div data-checkout-drawer="" className="fixed inset-y-0 end-0 w-full max-w-xl bg-surface border-s border-border shadow-2xl z-50 flex flex-col animate-in slide-in-from-right duration-200 font-sans">
        {/* Drawer Header */}
        <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-4 border-b border-border bg-surface-soft/80">
          <div className="flex min-w-0 items-center gap-3">
            <div className="w-10 h-10 shrink-0 rounded-xl bg-accent-subtle text-accent flex items-center justify-center border border-accent/20 shadow-2xs">
              <Receipt className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              {/* CLQ-8: the title wraps on a phone; the token badge stays one piece beside or under it. */}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <h2 className="text-base font-bold text-fg">Patient Checkout & Billing</h2>
                {queueToken && (
                  <span data-checkout-token="" className="shrink-0 whitespace-nowrap px-2 py-0.5 text-xs font-bold rounded-md bg-accent-subtle text-accent border border-accent/20">
                    Token #{queueToken.token_number}
                  </span>
                )}
              </div>
              <p className="text-xs text-fg-muted">Collect encounter fees, record payment, and issue receipt</p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="shrink-0 p-2 rounded-xl text-fg-subtle hover:text-fg-secondary hover:bg-surface-muted transition-colors cursor-pointer"
            aria-label="Close drawer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
          {/* Error Banner */}
          {error && (
            <div className="p-4 rounded-xl bg-danger-bg border border-danger-border/30 flex items-start gap-3 text-xs text-danger-fg animate-in fade-in">
              <AlertCircle className="w-4 h-4 text-danger-fg shrink-0 mt-0.5" />
              <div className="flex-1 font-medium">{error}</div>
            </div>
          )}

          {/* Success Banner */}
          {successNotice && (
            <div className="p-4 rounded-xl bg-success-bg border border-success-border/30 flex items-start gap-3 text-xs text-success-fg animate-in fade-in">
              <CheckCircle2 className="w-4 h-4 text-success-fg shrink-0 mt-0.5" />
              <div className="flex-1 font-medium">{successNotice}</div>
            </div>
          )}

          {/* Patient Card Banner */}
          {/* CLQ-8: on a phone the visit status goes under the patient; the meta line wraps between its parts, never inside one. */}
          <div data-checkout-patient-card="" className="p-4 rounded-2xl bg-surface-soft/70 border border-border flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-center gap-3.5">
              <div className="w-11 h-11 shrink-0 rounded-full bg-surface border border-border flex items-center justify-center text-fg-secondary font-bold text-sm shadow-2xs">
                <User className="w-5 h-5 text-fg-muted" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2">
                  <span className="min-w-0 break-words font-bold text-sm text-fg">{patient.full_name}</span>
                  {patient.sex && (
                    <span className="whitespace-nowrap text-xs text-fg-subtle capitalize">({patient.sex})</span>
                  )}
                </div>
                <div data-checkout-patient-meta="" className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-fg-muted mt-0.5">
                  {patient.age != null && <span className="whitespace-nowrap">{patient.age} yrs</span>}
                  {patient.phone && <span className="whitespace-nowrap">· {patient.phone}</span>}
                  {doctorName && (
                    <span className="flex min-w-0 items-center gap-1 text-accent font-medium">
                      · <Stethoscope className="w-3 h-3" /> {doctorName}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div data-checkout-visit-status="" className="flex shrink-0 items-center gap-2 sm:block sm:text-end">
              <span className="text-caption font-semibold uppercase text-fg-subtle block tracking-wider">
                Visit Status
              </span>
              <span
                className={cn(
                  "inline-flex items-center whitespace-nowrap px-2.5 py-0.5 rounded-full text-xs font-semibold border capitalize sm:mt-0.5",
                  visit.status === "completed"
                    ? "bg-success-bg text-success-fg border-success-border/30"
                    : visit.status === "in_consultation"
                      ? "bg-accent-2-bg text-accent-2-fg border-accent-2/30"
                      : "bg-warning-bg text-warning-fg border-warning-border/30"
                )}
              >
                {visit.status.replace("_", " ")}
              </span>
            </div>
          </div>

          {loadingBilling ? (
            <div className="p-8 text-center space-y-3">
              <Loader2 className="w-6 h-6 animate-spin text-accent mx-auto" />
              <p className="text-xs text-fg-muted">Loading billing encounter details...</p>
            </div>
          ) : loadFailed ? (
            <div className="p-8 text-center space-y-3" data-billing-unavailable="">
              <p className="text-body-sm text-fg-muted">Nothing can be collected until the bill loads. Nothing was charged.</p>
              <Button type="button" variant="secondary" onClick={() => setReloads((n) => n + 1)}>
                Try again
              </Button>
            </div>
          ) : isCompleted || (invoice && balanceDue === 0 && invoice.status === "paid") ? (
            /* Post-Checkout / Fully Paid Receipt View */
            <div className="space-y-6 animate-in fade-in">
              <div className="p-5 rounded-2xl bg-success-bg border border-success-border/30 text-center space-y-2">
                <div className="w-12 h-12 rounded-full bg-success-bg text-success-fg flex items-center justify-center mx-auto shadow-2xs">
                  <CheckCircle2 className="w-6 h-6" />
                </div>
                <h3 className="font-bold text-base text-success-fg">Patient Checkout Complete</h3>
                <p className="text-xs text-success-fg">
                  All encounter charges have been collected. The patient visit is marked as completed.
                </p>
              </div>

              {/* Receipt Summary Card */}
              <div className="p-5 rounded-2xl border border-border bg-surface space-y-4 shadow-2xs">
                <div className="flex items-center justify-between border-b border-border-subtle pb-3">
                  <div>
                    <span className="text-xs font-semibold text-fg-subtle block uppercase tracking-wider">
                      Tax Invoice & Receipt
                    </span>
                    <span className="text-sm font-bold text-fg">
                      #{invoice?.invoice_number || `INV-${visit.id.slice(0, 8)}`}
                    </span>
                  </div>
                  <span className="px-3 py-1 rounded-full text-xs font-bold bg-success-bg text-success-fg border border-success-border/30">
                    PAID IN FULL
                  </span>
                </div>

                {/* Line Items List */}
                <div className="divide-y divide-border-subtle text-xs">
                  {items.map((item) => (
                    <div key={item.id} className="py-2.5 flex items-center justify-between">
                      <div>
                        <span className="font-semibold text-fg block">{item.description}</span>
                        <span className="text-caption text-fg-subtle capitalize">
                          {item.item_type} · Qty {item.quantity} × {inr(item.unit_price)}
                        </span>
                      </div>
                      <span className="font-bold text-fg">{inr(item.total_price)}</span>
                    </div>
                  ))}
                </div>

                {/* Totals Breakdown */}
                <div className="pt-3 border-t border-border-subtle space-y-1.5 text-xs">
                  <div className="flex justify-between text-fg-muted">
                    <span>Total Billed:</span>
                    <span className="font-semibold text-fg">{inr(currentTotalAmount)}</span>
                  </div>
                  <div className="flex justify-between text-fg-muted">
                    <span>Amount Collected:</span>
                    <span className="font-semibold text-success-fg">{inr(totalPaid)}</span>
                  </div>
                  <div className="flex justify-between text-sm font-bold text-fg pt-2 border-t border-border-subtle">
                    <span>Balance Due:</span>
                    <span className="text-success-fg">{inr(0)}</span>
                  </div>
                </div>

                {/* Past Payments List */}
                {payments.length > 0 && (
                  <div className="pt-3 border-t border-border-subtle">
                    <span className="text-caption font-bold text-fg-subtle uppercase tracking-wider block mb-2">
                      Payment Transactions
                    </span>
                    <div className="space-y-1.5">
                      {payments.map((p) => (
                        <div
                          key={p.id}
                          className="p-2.5 rounded-xl bg-surface-soft border border-border-subtle flex items-center justify-between text-xs"
                        >
                          <div className="flex items-center gap-2">
                            {p.payment_method === "cash" ? (
                              <Banknote className="w-4 h-4 text-success-fg" />
                            ) : p.payment_method === "upi" ? (
                              <QrCode className="w-4 h-4 text-accent" />
                            ) : (
                              <CreditCard className="w-4 h-4 text-accent-2-fg" />
                            )}
                            <div>
                              <span className="font-semibold text-fg capitalize">
                                {p.payment_method} Payment
                              </span>
                              {p.reference_number && (
                                <span className="text-caption text-fg-subtle block tabular-nums">
                                  Ref: {p.reference_number}
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="font-bold text-success-fg">{inr(Number(p.amount))}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* WhatsApp status notice */}
              {whatsAppStatus && (
                <div className="p-3.5 rounded-xl bg-accent-tint border border-accent-border text-xs text-accent-fg font-medium animate-in fade-in">
                  {whatsAppStatus}
                </div>
              )}

              {/* Action Buttons for Receipt & Closing */}
              <div className="space-y-3 pt-2">
                <div className="grid grid-cols-2 gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handlePrintReceipt}
                    className="h-11 rounded-xl text-xs font-semibold border-border text-fg-secondary hover:bg-hover flex items-center justify-center gap-2 cursor-pointer shadow-2xs"
                  >
                    <Printer className="w-4 h-4 text-fg-muted" />
                    <span>Print Receipt (PDF)</span>
                  </Button>

                  <Button
                    type="button"
                    onClick={handleShareWhatsApp}
                    disabled={whatsAppSending || !patient.phone}
                    className="h-11 rounded-xl text-xs font-semibold bg-success-solid hover:bg-success-solid/90 text-fg-on-accent flex items-center justify-center gap-2 cursor-pointer shadow-2xs"
                  >
                    {whatsAppSending ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Share2 className="w-4 h-4" />
                    )}
                    <span>WhatsApp Receipt</span>
                  </Button>
                </div>

                <Button
                  type="button"
                  onClick={onClose}
                  className="w-full h-11 rounded-xl bg-fg text-fg-on-accent hover:bg-fg/90 font-semibold text-xs cursor-pointer shadow-theme-xs"
                >
                  Done & Close
                </Button>
              </div>
            </div>
          ) : (
            /* Active Billing & Payment Collection Flow */
            <div className="space-y-6">
              {/* Encounter Charges Card */}
              <div className="p-5 rounded-2xl border border-border bg-surface space-y-4 shadow-2xs">
                <div className="flex items-center justify-between border-b border-border-subtle pb-3">
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-fg-muted">
                      Encounter Itemization
                    </h3>
                    <p className="text-xs text-fg-subtle mt-0.5">
                      {invoice ? `Invoice #${invoice.invoice_number}` : "Configure consultation and procedure charges"}
                    </p>
                  </div>
                  {invoice && (
                    <span
                      className={cn(
                        "px-2.5 py-0.5 text-xs font-bold rounded-full capitalize",
                        invoice.status === "paid"
                          ? "bg-success-bg text-success-fg border border-success-border/30"
                          : "bg-warning-bg text-warning-fg border border-warning-border/30"
                      )}
                    >
                      {invoice.status}
                    </span>
                  )}
                </div>

                {/* Consultation Fee (Only editable when creating new invoice) */}
                {!invoice && (
                  <div className="space-y-2">
                    <Field label="OPD Consultation Fee" htmlFor="consultationFee" required>
                      <MoneyInput
                        id="consultationFee"
                        value={consultationFee === null ? null : toPaise(consultationFee)}
                        placeholder="Enter the fee"
                        onValueChange={(paise) => setConsultationFee(paise === null ? null : fromPaise(paise))}
                        className="font-bold text-fg rounded-xl"
                      />
                    </Field>

                    {feeChips.length > 0 && (
                      <ChipGroup
                        type="single"
                        aria-label="Clinic fees"
                        className="pt-1"
                        items={feeChips}
                        value={consultationFee === null ? "" : String(consultationFee)}
                        onValueChange={(value) => {
                          if (value) setConsultationFee(Number(value));
                        }}
                      />
                    )}
                  </div>
                )}

                {/* Items List (Already on Invoice or in Draft) */}
                <div className="space-y-2">
                  <span className="text-xs font-semibold text-fg-secondary block">Billed Services & Charges</span>

                  {invoice ? (
                    /* Existing Invoice Items */
                    items.length > 0 ? (
                      <div className="divide-y divide-border-subtle rounded-xl border border-border overflow-hidden text-xs">
                        {items.map((item) => (
                          <div
                            key={item.id}
                            className="p-3 flex items-center justify-between bg-surface hover:bg-hover/50 transition-colors"
                          >
                            <div>
                              <span className="font-semibold text-fg block">{item.description}</span>
                              <span className="text-caption text-fg-subtle capitalize">
                                {item.item_type} · Qty {item.quantity} × {inr(item.unit_price)}
                              </span>
                            </div>
                            <div className="flex items-center gap-2.5">
                              <span className="font-bold text-fg">{inr(item.total_price)}</span>
                              {!linesLocked && (
                                <button
                                  type="button"
                                  onClick={() => handleRemoveItem(-1, item.id)}
                                  disabled={lineCommand.pending}
                                  className="p-1 rounded-lg text-fg-subtle hover:text-danger-fg hover:bg-danger-bg transition-colors cursor-pointer"
                                  title="Remove charge"
                                  aria-label={`Remove ${item.description}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="p-3 text-center text-xs text-fg-subtle border border-dashed rounded-xl">
                        No items found on this invoice.
                      </div>
                    )
                  ) : (
                    /* New Invoice Draft Additional Items */
                    additionalItems.length > 0 && (
                      <div className="divide-y divide-border-subtle rounded-xl border border-border overflow-hidden text-xs">
                        {additionalItems.map((item, idx) => (
                          <div
                            key={idx}
                            className="p-3 flex items-center justify-between bg-surface hover:bg-hover/50 transition-colors"
                          >
                            <span className="font-medium text-fg">{item.description}</span>
                            <div className="flex items-center gap-2.5">
                              <span className="font-bold text-fg">{inr(item.unit_price)}</span>
                              <button
                                type="button"
                                onClick={() => handleRemoveItem(idx)}
                                className="p-1 rounded-lg text-fg-subtle hover:text-danger-fg hover:bg-danger-bg transition-colors cursor-pointer"
                                title="Remove charge"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                  )}
                </div>

                {/* D-4: once money was taken the lines are read-only. */}
                {linesLocked && (
                  <p className="text-body-sm text-fg-muted" data-lines-locked="">
                    Money was already taken on this bill. Refund or void to change this bill.
                  </p>
                )}

                {/* Add Additional Service / Procedure Section */}
                {!linesLocked && (
                <div className="p-4 rounded-xl bg-surface-soft/80 border border-border space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-fg-secondary flex items-center gap-1.5">
                      Add Additional Service / Procedure
                    </span>
                    {isAddingItem && <Loader2 className="w-3.5 h-3.5 animate-spin text-accent" />}
                  </div>

                  {/* Quick suggestion chips */}
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_SERVICES.map((qs) => (
                      <button
                        key={qs.description}
                        type="button"
                        onClick={() => handleAddProcedure(qs.description, qs.fee)}
                        disabled={isAddingItem}
                        className="px-2.5 py-1 rounded-lg bg-surface border border-border hover:border-accent text-fg-secondary hover:text-accent text-caption font-medium transition-all shadow-2xs flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3 h-3 text-accent" />
                        <span>{qs.description}</span>
                        <span className="text-fg-subtle font-semibold">({inr(qs.fee)})</span>
                      </button>
                    ))}
                  </div>

                  {/* Custom Charge Input Row */}
                  <div className="grid grid-cols-12 gap-2 pt-1">
                    <div className="col-span-7">
                      <Input
                        placeholder="Custom procedure or service"
                        aria-label="Custom procedure or service"
                        value={procedureDescription}
                        onChange={(e) => setProcedureDescription(e.target.value)}
                        invalid={Boolean(chargeErrors.description)}
                        aria-describedby={chargeErrors.description ? "custom-charge-description-error" : undefined}
                        className="text-xs rounded-xl"
                      />
                    </div>
                    <div className="col-span-3">
                      <MoneyInput
                        placeholder="Fee"
                        aria-label="Fee"
                        value={procedureFee === null ? null : toPaise(procedureFee)}
                        onValueChange={(paise) => setProcedureFee(paise === null ? null : fromPaise(paise))}
                        invalid={Boolean(chargeErrors.unit_price)}
                        aria-describedby={chargeErrors.unit_price ? "custom-charge-fee-error" : undefined}
                        className="text-xs rounded-xl"
                      />
                    </div>
                    <div className="col-span-2">
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => handleAddProcedure()}
                        disabled={
                          isAddingItem ||
                          !procedureDescription.trim() ||
                          typeof procedureFee !== "number" ||
                          procedureFee <= 0 ||
                          Boolean(chargeErrors.description || chargeErrors.unit_price)
                        }
                        className="w-full text-xs font-semibold h-10 rounded-xl border-border-strong hover:bg-surface-muted cursor-pointer"
                      >
                        Add
                      </Button>
                    </div>
                    {/* Field-level errors of the custom charge (the bounds the database enforces, V2-07 07-04a F-8) */}
                    {chargeErrors.description && (
                      <p id="custom-charge-description-error" role="alert" className="col-span-12 text-label text-danger-fg">
                        {chargeErrors.description}
                      </p>
                    )}
                    {chargeErrors.unit_price && (
                      <p id="custom-charge-fee-error" role="alert" className="col-span-12 text-label text-danger-fg">
                        {chargeErrors.unit_price}
                      </p>
                    )}
                  </div>
                </div>

                )}

                {/* Discount: a new bill's draft discount, or an issued, unpaid invoice's (set_invoice_discount). */}
                {!invoice && (
                  <Field label="Special Discount" htmlFor="checkoutDiscount">
                    <MoneyInput
                      id="checkoutDiscount"
                      value={discountInvalid ? null : toPaise(discount)}
                      onValueChange={(paise, { empty }) => {
                        setDiscountInvalid(paise === null && !empty);
                        if (paise !== null || empty) setDiscount(paise === null ? 0 : fromPaise(paise));
                      }}
                      className="font-medium text-fg rounded-xl"
                    />
                  </Field>
                )}
                {invoice && !linesLocked && (
                  <Field label="Special Discount" htmlFor="invoiceDiscount">
                    <div className="flex items-center gap-2">
                      <MoneyInput
                        id="invoiceDiscount"
                        value={discountDraftInvalid ? null : toPaise(discountDraft ?? invoice.discount)}
                        onValueChange={(paise, { empty }) => {
                          setDiscountDraftInvalid(paise === null && !empty);
                          if (paise !== null || empty) setDiscountDraft(paise === null ? 0 : fromPaise(paise));
                        }}
                        className="font-medium text-fg rounded-xl"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        onClick={handleApplyDiscount}
                        disabled={lineCommand.pending || discountDraftInvalid || discountDraft === null || discountDraft === invoice.discount}
                        className="h-11 px-4 text-xs font-semibold rounded-xl"
                      >
                        Apply
                      </Button>
                    </div>
                  </Field>
                )}

                {/* Financial Summary Hierarchy (Matches DESIGN.md) */}
                <div className="p-4 rounded-xl bg-surface-soft border border-border space-y-2 text-xs">
                  <div className="flex justify-between text-fg-secondary">
                    <span>Subtotal:</span>
                    <span className="font-semibold text-fg">
                      {inr(invoice ? invoice.subtotal : draftSubtotal)}
                    </span>
                  </div>

                  {(invoice ? invoice.discount > 0 : discount > 0) && (
                    <div className="flex justify-between text-success-fg">
                      <span>Discount:</span>
                      <span className="font-semibold">
                        {formatINR(-toPaise(invoice ? invoice.discount : discount))}
                      </span>
                    </div>
                  )}

                  <div className="flex justify-between text-fg font-semibold pt-1 border-t border-border">
                    <span>Total Billed:</span>
                    <span>{inr(currentTotalAmount)}</span>
                  </div>

                  {totalPaid > 0 && (
                    <div className="flex justify-between text-success-fg font-medium">
                      <span>Amount Already Paid:</span>
                      <span>{inr(totalPaid)}</span>
                    </div>
                  )}

                  <div className="flex justify-between text-sm font-bold pt-2 border-t border-border">
                    <span className="text-fg">Balance Due:</span>
                    <span className={balanceDue > 0 ? "text-danger-fg" : "text-success-fg"}>
                      {inr(balanceDue)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Payment Collection Form (When Balance Remains) */}
              {balanceDue > 0 ? (
                <form ref={paymentFormRef} onSubmit={handleCheckoutAndPay} className="space-y-4 pt-1">
                  <div className="p-5 rounded-2xl border border-border bg-surface space-y-4 shadow-2xs">
                    <div className="flex items-center justify-between border-b border-border-subtle pb-3">
                      <div>
                        <h3 className="text-xs font-bold uppercase tracking-wider text-fg-muted">
                          Collect Payment
                        </h3>
                        <p className="text-xs text-fg-subtle mt-0.5">
                          Specify payment mode and record transaction receipt
                        </p>
                      </div>
                      <span className="px-2.5 py-0.5 text-xs font-bold rounded-md bg-warning-bg text-warning-fg border border-warning-border/30">
                        {inr(balanceDue)} Pending
                      </span>
                    </div>

                    {/* Amount to Collect Input */}
                    <Field label="Amount to Collect" htmlFor="collectAmount" required>
                      <MoneyInput
                        id="collectAmount"
                        value={amountInvalid ? null : toPaise(amountToPay)}
                        maxPaise={toPaise(balanceDue)}
                        overMaxMessage="More than the balance"
                        onValueChange={(paise) => {
                          setAmountInvalid(paise === null);
                          if (paise !== null) setAmountToPay(fromPaise(paise));
                        }}
                        className="font-bold text-lg text-fg h-12 rounded-xl"
                        required
                      />
                    </Field>

                    {amountToPay !== balanceDue && (
                      <div className="flex items-center justify-between text-xs text-warning-fg bg-warning-bg p-2.5 rounded-xl border border-warning-border/30">
                        <span>Partial payment selected. Remaining balance will stay due.</span>
                        <button
                          type="button"
                          onClick={() => {
                            setAmountInvalid(false);
                            setAmountToPay(balanceDue);
                          }}
                          className="font-bold underline cursor-pointer hover:text-warning-fg"
                        >
                          Reset to Full ({inr(balanceDue)})
                        </button>
                      </div>
                    )}

                    {/* Payment Method Selector Tiles */}
                    <div className="space-y-1.5">
                      <span className="text-xs font-semibold text-fg-secondary block">Payment Mode</span>
                      <div className="grid grid-cols-3 gap-3">
                        <button
                          type="button"
                          onClick={() => setPaymentMethod("cash")}
                          className={cn(
                            "p-3 rounded-xl border flex flex-col items-center gap-1.5 text-xs font-semibold transition-all cursor-pointer shadow-2xs",
                            paymentMethod === "cash"
                              ? "bg-accent-subtle border-accent text-accent ring-1 ring-accent"
                              : "bg-surface border-border text-fg-secondary hover:bg-hover"
                          )}
                        >
                          <Banknote className="w-5 h-5 text-success-fg" />
                          <span>Cash</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setPaymentMethod("upi")}
                          className={cn(
                            "p-3 rounded-xl border flex flex-col items-center gap-1.5 text-xs font-semibold transition-all cursor-pointer shadow-2xs",
                            paymentMethod === "upi"
                              ? "bg-accent-subtle border-accent text-accent ring-1 ring-accent"
                              : "bg-surface border-border text-fg-secondary hover:bg-hover"
                          )}
                        >
                          <QrCode className="w-5 h-5 text-accent" />
                          <span>UPI / QR</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setPaymentMethod("card")}
                          className={cn(
                            "p-3 rounded-xl border flex flex-col items-center gap-1.5 text-xs font-semibold transition-all cursor-pointer shadow-2xs",
                            paymentMethod === "card"
                              ? "bg-accent-subtle border-accent text-accent ring-1 ring-accent"
                              : "bg-surface border-border text-fg-secondary hover:bg-hover"
                          )}
                        >
                          <CreditCard className="w-5 h-5 text-accent-2-fg" />
                          <span>Debit / Card</span>
                        </button>
                      </div>
                    </div>

                    {/* Reference / UTR field for non-cash */}
                    {paymentMethod !== "cash" && (
                      <Field
                        label={paymentMethod === "upi" ? "UPI UTR / Reference ID" : "Card Auth / Slip Number"}
                        htmlFor="drawerRefNum"
                      >
                        <Input
                          id="drawerRefNum"
                          type="text"
                          placeholder={
                            paymentMethod === "upi" ? "e.g. 423987123456" : "e.g. AUTH-98712"
                          }
                          value={referenceNumber}
                          onChange={(e) => setReferenceNumber(e.target.value)}
                          className="text-xs rounded-xl"
                        />
                      </Field>
                    )}

                    {/* Optional staff notes */}
                    <Field label="Staff Notes (Optional)" htmlFor="drawerNotes">
                      <Input
                        id="drawerNotes"
                        type="text"
                        placeholder="Internal receipt notes if any"
                        value={paymentNotes}
                        onChange={(e) => setPaymentNotes(e.target.value)}
                        className="text-xs rounded-xl"
                      />
                    </Field>
                  </div>

                  {/* Primary Action Buttons */}
                  <div className="pt-2 flex flex-wrap items-center justify-end gap-3">
                    <SaveStatus {...paymentStatus} className="me-auto" />
                    <Button
                      type="button"
                      variant="outline"
                      onClick={onClose}
                      disabled={isPending}
                      className="h-11 px-5 text-xs font-semibold rounded-xl border-border cursor-pointer"
                    >
                      Cancel
                    </Button>

                    <Button
                      type="submit"
                      disabled={isPending || amountInvalid || discountInvalid || amountToPay <= 0 || (!invoice && consultationFee === null)}
                      className="h-11 px-6 rounded-xl bg-accent text-fg-on-accent hover:bg-accent-hover font-semibold text-xs shadow-theme-xs cursor-pointer flex items-center gap-2"
                    >
                      {isPending ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Recording Checkout...</span>
                        </>
                      ) : (
                        <>
                          <IndianRupee className="w-4 h-4" />
                          <span>Collect {inr(amountToPay)} & Checkout</span>
                        </>
                      )}
                    </Button>
                  </div>
                </form>
              ) : (
                /* No balance due but invoice exists */
                <div className="p-5 rounded-2xl bg-surface-soft border border-border text-center space-y-3">
                  <CheckCircle2 className="w-8 h-8 text-success-fg mx-auto" />
                  <div className="font-bold text-sm text-fg">Encounter Balance is Zero</div>
                  <p className="text-xs text-fg-muted">
                    No further payment is due for this visit. You can complete the checkout.
                  </p>
                  <Button
                    type="button"
                    onClick={async () => {
                      const done = await completeCommand.run((clientRequestId) => completeVisit(visit.id, clientRequestId, visit.rowVersion));
                      if (!done.ok) {
                        setError(done.error.message);
                        return;
                      }
                      setIsCompleted(true);
                      onSuccess();
                    }}
                    className="h-11 px-6 rounded-xl bg-accent text-fg-on-accent hover:bg-accent-hover font-semibold text-xs cursor-pointer"
                  >
                    Mark Visit Completed
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
