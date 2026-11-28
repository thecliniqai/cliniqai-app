"use server";

import { resolveServiceContext } from "@/lib/auth/context";
import type {
  CreateInvoiceInput,
  CollectPaymentRequest,
  RecordPaymentRequest,
  CompleteAndBillRequest,
  AddInvoiceItemInput,
  AddInvoiceItemRequest,
  UpdateInvoiceItemInput,
  UpdateInvoiceItemRequest,
  RemoveInvoiceItemInput,
  RemoveInvoiceItemRequest,
  SetInvoiceDiscountInput,
  SetInvoiceDiscountRequest,
  SignAndBillContext,
  CancelInvoiceInput,
  CancelInvoiceRequest,
  RefundPaymentInput,
  RefundPaymentRequest,
  VoidInvoiceInput,
  VoidInvoiceRequest,
  InvoiceSheet,
} from "./schema";
import { contextFailureToAppError } from "@/lib/commands/context-error";
import { toCommandResult } from "@/lib/commands/command-result";
import type { Result as CommandResult } from "@/lib/errors/app-error";
import * as billingService from "./service";
import type {
  RecordPaymentResult,
  GetVisitBillingResult,
  GetReceiptPdfResult,
  SendConsolidatedConsultationWhatsAppInput,
} from "./service";
import { markAction } from "@/lib/observability/db-timing";
import { expectedVersionError } from "@/lib/errors/expected-version";

export type {
  CreateInvoiceValue,
  InvoiceLinesValue,
  InvoiceCorrectionValue,
  RecordPaymentResult,
  GetVisitBillingResult,
  CompleteAndBillResult,
  CompleteAndBillValue,
  GetReceiptPdfResult,
  SendConsolidatedConsultationWhatsAppInput,
} from "./service";

// Each action authenticates and checks permission before it reads any input and derives the tenant and actor from
// the session (ADR-0005 D1), then delegates to the server-only service. Failure shapes are unchanged.
// PO-3 (V2-05 05-02b): invoicing, item edits and payment collection need `billing:collect` (owner, admin,
// receptionist); doctors bill their own visit only through completeAndBillConsultation (Sign & Bill).

type Result<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;

/**
 * Creates the visit's invoice as one atomic command (V2-07 07-02, 07-04a F-10). Returns a `Result` (with the `AppError`
 * code the client's `useCommand` needs, as `collectPayment` does); `client_request_id` is required.
 */
export async function createInvoice(input: CreateInvoiceInput): Promise<CommandResult<billingService.CreateInvoiceValue>> {
  await markAction("billing.create_invoice");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.invoice.create" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await billingService.createInvoice(resolved.ctx, input);
  return result;
}

export async function recordPayment(input: RecordPaymentRequest): Promise<RecordPaymentResult> {
  await markAction("billing.record_payment");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.payment.record" });
  if (!resolved.ok) return { success: false, error: resolved.error };
  const invalid = expectedVersionError(input?.expected_invoice_version);
  if (invalid) return { success: false, error: invalid.message };
  const result = await billingService.recordPayment(resolved.ctx, input);
  return result;
}

/**
 * Desk checkout as one atomic command (V2-07 07-02): the visit's invoice and its payment in one transaction. Returns a
 * `Result` (with the `AppError` code the client's `useCommand` needs); `client_request_id` is required.
 */
export async function collectPayment(input: CollectPaymentRequest): Promise<CommandResult<billingService.CollectPaymentValue>> {
  await markAction("billing.collect_payment");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.payment.collect" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await billingService.collectPayment(resolved.ctx, input);
  return result;
}

export async function getVisitBillingDetails(visitId: string): Promise<GetVisitBillingResult> {
  await markAction("billing.get_visit_billing_details");
  const resolved = await resolveServiceContext("appointments:view");
  if (!resolved.ok) return { success: false, error: resolved.error };
  return billingService.getVisitBillingDetails(resolved.ctx, visitId);
}

/**
 * The invoice line commands (V2-10 10-03, migration 000142): add, change or remove one charge, or set the discount, as one command each. `billing:collect`
 * (sensitive). The screen sends the invoice version it shows; a call without one is refused (never "nothing compared"). Returns a `Result` for `useCommand`.
 */
export async function addInvoiceItem(input: AddInvoiceItemRequest): Promise<CommandResult<billingService.InvoiceLinesValue>> {
  await markAction("billing.add_invoice_item");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.invoice_item.add" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  return billingService.addInvoiceItem(resolved.ctx, input as AddInvoiceItemInput);
}

export async function updateInvoiceItem(input: UpdateInvoiceItemRequest): Promise<CommandResult<billingService.InvoiceLinesValue>> {
  await markAction("billing.update_invoice_item");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.invoice_item.update" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  return billingService.updateInvoiceItem(resolved.ctx, input as UpdateInvoiceItemInput);
}

export async function removeInvoiceItem(input: RemoveInvoiceItemRequest): Promise<CommandResult<billingService.InvoiceLinesValue>> {
  await markAction("billing.remove_invoice_item");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.invoice_item.remove" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  return billingService.removeInvoiceItem(resolved.ctx, input as RemoveInvoiceItemInput);
}

export async function setInvoiceDiscount(input: SetInvoiceDiscountRequest): Promise<CommandResult<billingService.InvoiceLinesValue>> {
  await markAction("billing.set_invoice_discount");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.invoice.discount" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  return billingService.setInvoiceDiscount(resolved.ctx, input as SetInvoiceDiscountInput);
}

/**
 * Bill corrections (V2-10 10-04, migration 000143; D-3, D-5): cancel (nothing collected; `billing:collect`), refund (part; `billing:refund`) and void (all
 * money returned; `billing:refund`), one command each with a reason code. Sensitive. The sheet sends the invoice version it shows; a call without one is
 * refused. Returns a `Result` for `useCommand`.
 */
export async function cancelInvoice(input: CancelInvoiceRequest): Promise<CommandResult<billingService.InvoiceCorrectionValue>> {
  await markAction("billing.cancel_invoice");
  const resolved = await resolveServiceContext("billing:collect", "full", { sensitive: "billing.invoice.cancel" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  return billingService.cancelInvoice(resolved.ctx, input as CancelInvoiceInput);
}

export async function refundPayment(input: RefundPaymentRequest): Promise<CommandResult<billingService.InvoiceCorrectionValue>> {
  await markAction("billing.refund_payment");
  const resolved = await resolveServiceContext("billing:refund", "full", { sensitive: "billing.refund" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  return billingService.refundPayment(resolved.ctx, input as RefundPaymentInput);
}

export async function voidInvoice(input: VoidInvoiceRequest): Promise<CommandResult<billingService.InvoiceCorrectionValue>> {
  await markAction("billing.void_invoice");
  const resolved = await resolveServiceContext("billing:refund", "full", { sensitive: "billing.invoice.void" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  return billingService.voidInvoice(resolved.ctx, input as VoidInvoiceInput);
}

/** The invoice sheet's one read (V2-10 10-04): header with its money, lines, payments and refunds. `billing:view`. */
export async function getInvoiceSheet(invoiceId: string): Promise<CommandResult<InvoiceSheet>> {
  await markAction("billing.get_invoice_sheet");
  const resolved = await resolveServiceContext("billing:view");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  return billingService.getInvoiceSheet(resolved.ctx, invoiceId);
}

/**
 * Solo Doctor Workflow as one atomic command (V2-07 07-03): signs the consultation, creates the invoice and, when the fee
 * is collected, records the payment, all in one transaction. Returns a `Result` (with the `AppError` code the client's
 * `useCommand` needs); `client_request_id` is required. The command checks each part's permission (sign:
 * consultations:edit; invoice: billing:collect or the visit's own doctor; payment, only when `payment_collected`:
 * billing:collect, refused before anything is signed); the receipt PDF and WhatsApp follow after the commit.
 */
export async function completeAndBillConsultation(
  input: CompleteAndBillRequest
): Promise<CommandResult<billingService.CompleteAndBillValue>> {
  await markAction("billing.complete_and_bill_consultation");
  const resolved = await resolveServiceContext("consultations:edit", "full", { sensitive: "billing.complete_and_bill" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  // V2-10 10-02 (09E deferred item): the screen sends the visit version it read when it opened; a call without one is refused, never "nothing compared".
  const invalid = expectedVersionError(input?.expected_version);
  if (invalid) return { ok: false, error: invalid };
  const result = await billingService.completeAndBillConsultation(resolved.ctx, input);
  return toCommandResult(result, (ok) => {
    const { success, ...value } = ok;
    void success;
    return value;
  });
}

/**
 * Sign & Bill's one read when it opens (V2-10 10-02, D-10): the clinic's fees now, the accepted methods, the visit's version (sent back with the sign-off)
 * and the live invoice if any. `consultations:edit` (the doctor; the database also requires the visit's own doctor unless the caller holds billing:collect).
 */
export async function getSignAndBillContext(visitId: string): Promise<CommandResult<SignAndBillContext>> {
  await markAction("billing.get_sign_and_bill_context");
  const resolved = await resolveServiceContext("consultations:edit");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  return billingService.getSignAndBillContext(resolved.ctx, visitId);
}

/**
 * The receipt's words for the in-app view and its print copy (V2-10 10-05): the payload the PDF is drawn from, nothing stored. `appointments:view` (as the
 * receipt route; RLS narrows a doctor to the receipts of their own visits).
 */
export async function getReceiptView(invoiceId: string): Promise<billingService.GetReceiptViewResult> {
  await markAction("billing.get_receipt_view");
  const resolved = await resolveServiceContext("appointments:view");
  if (!resolved.ok) return { success: false, error: resolved.error };
  return billingService.getReceiptView(resolved.ctx, invoiceId);
}

export async function getInvoiceReceiptPdfSignedUrl(invoiceId: string): Promise<GetReceiptPdfResult> {
  await markAction("billing.get_invoice_receipt_pdf_signed_url");
  const resolved = await resolveServiceContext("appointments:view");
  if (!resolved.ok) return { success: false, error: resolved.error };
  return billingService.getInvoiceReceiptPdfSignedUrl(resolved.ctx, invoiceId);
}

export async function shareReceiptViaWhatsApp(
  invoiceId: string
): Promise<Result<typeof billingService.shareReceiptViaWhatsApp>> {
  await markAction("billing.share_receipt_via_whats_app");
  const resolved = await resolveServiceContext("billing:view");
  if (!resolved.ok) return { success: false, error: resolved.error };
  return billingService.shareReceiptViaWhatsApp(resolved.ctx, invoiceId);
}

export async function sendConsolidatedConsultationWhatsApp(
  input: SendConsolidatedConsultationWhatsAppInput
): Promise<Result<typeof billingService.sendConsolidatedConsultationWhatsApp>> {
  await markAction("billing.send_consolidated_consultation_whats_app");
  const resolved = await resolveServiceContext("prescriptions:view");
  if (!resolved.ok) return { success: false, error: resolved.error };
  return billingService.sendConsolidatedConsultationWhatsApp(resolved.ctx, input);
}
