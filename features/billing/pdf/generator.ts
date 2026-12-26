import "server-only";

import React from "react";
import { pdf } from "@react-pdf/renderer";
import { recordAudit } from "@/lib/audit/audit";
import type { ServiceContext } from "@/lib/auth/context";
import { Database } from "@/lib/db/types";
import type { SupabaseClient } from "@supabase/supabase-js";
import { uploadFile, downloadFile, getSignedUrl, getStorageProviderForDb, VIEW_LINK_TTL_SECONDS } from "@/lib/storage";
import { ReceiptDocument, ReceiptPdfPayload } from "./receipt-document";
import { invoiceMoney } from "../invoice-money";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { isUuid } from "@/lib/utils/filter-values";

export interface GenerateReceiptPdfResult {
  signedUrl: string;
  storagePath: string;
  buffer: Buffer;
  /** False when the upload failed (logged): the receipt can still be shown, its stored copy is missing. */
  stored: boolean;
}

/**
 * Converts a Node ReadableStream or raw buffer into a single Buffer.
 */
async function streamToBuffer(stream: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(stream)) {
    return stream;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (stream && typeof (stream as any)[Symbol.asyncIterator] === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of stream as AsyncIterable<Uint8Array | Buffer | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return Buffer.from(stream as any);
}

/**
 * Compiles a clinic payment receipt into a PDF (the clinic's paper, A4 or A5) on the server,
 * uploads it via the unified storage abstraction (lib/storage/),
 * generates a 5-minute signed URL (`VIEW_LINK_TTL_SECONDS`, 06-09b N-1), and records an audit log entry.
 */
export async function generateAndArchiveReceiptPdf(
  ctx: ServiceContext,
  payload: ReceiptPdfPayload
): Promise<GenerateReceiptPdfResult> {
  // The receipt is always archived under the acting tenant (ADR-0005 D1); a payload for another tenant is refused.
  if (payload.tenant_id !== ctx.tenantId) {
    throw new Error("Receipt payload does not belong to the active clinic.");
  }

  const result = await renderAndArchiveReceipt(ctx.db, payload);

  // Record compliance audit trail (AGENTS.md §9, §10)
  try {
    await recordAudit(ctx, {
      action: "invoice.generate_receipt_pdf",
      entityType: "invoice",
      entityId: payload.invoice_id,
      metadata: {
        invoice_number: payload.invoice_number,
        total_amount: payload.total_amount,
        storage_path: result.storagePath,
      },
    });
  } catch (auditErr) {
    log.warn({ event: "billing.receipt_pdf_audit.failed", code: errorTag(auditErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
  }

  return result;
}

/** The receipt's PDF bytes from its payload (nothing stored). */
async function renderReceiptBuffer(payload: ReceiptPdfPayload): Promise<Buffer> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = React.createElement(ReceiptDocument, { payload }) as any;
  const instance = pdf(doc);
  const stream = await instance.toBuffer();
  return streamToBuffer(stream);
}

/**
 * The receipt route's PDF (V2-10 10-06, L-4(c) / independent review 9; D-12 "rendered on demand"): drawn from the payload on every request and NOT uploaded
 * to Storage (the stored copy went stale after a refund, and every view re-uploaded it). The route is fetched when the person presses Download or Share
 * (the share button no longer prefetches), so one `invoice.generate_receipt_pdf` audit row per PDF handed out. The archive (`generateAndArchiveReceiptPdf`)
 * stays for Sign & Bill's post-commit receipt, which its replay check (`receiptArchived`) reads.
 */
export async function renderReceiptPdf(ctx: ServiceContext, payload: ReceiptPdfPayload): Promise<Buffer> {
  if (payload.tenant_id !== ctx.tenantId) {
    throw new Error("Receipt payload does not belong to the active clinic.");
  }
  const buffer = await renderReceiptBuffer(payload);
  try {
    await recordAudit(ctx, {
      action: "invoice.generate_receipt_pdf",
      entityType: "invoice",
      entityId: payload.invoice_id,
      metadata: { invoice_number: payload.invoice_number, total_amount: payload.total_amount },
    });
  } catch (auditErr) {
    log.warn({ event: "billing.receipt_pdf_audit.failed", code: errorTag(auditErr), requestId: await getRequestId(), tenantId: ctx.tenantId });
  }
  return buffer;
}

/** Renders, uploads and signs a receipt through the given client. No audit: callers own that. */
async function renderAndArchiveReceipt(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: SupabaseClient<Database, any, any>,
  payload: ReceiptPdfPayload
): Promise<GenerateReceiptPdfResult> {
  // 1. Render React-PDF document to binary buffer server-side
  const buffer = await renderReceiptBuffer(payload);

  // 2. Define deterministic storage path: ${tenant_id}/receipts/inv_${invoice_id}.pdf
  const storagePath = `${payload.tenant_id}/receipts/inv_${payload.invoice_id}.pdf`;

  // 3. Resolve storage provider bound to the given client
  const storageProvider = getStorageProviderForDb(db, "prescriptions");

  // 4. Upload using unified storage abstraction
  let stored = true;
  try {
    await uploadFile(
      {
        path: storagePath,
        buffer,
        contentType: "application/pdf",
        bucket: "prescriptions",
        upsert: true,
      },
      storageProvider
    );
  } catch (uploadErr) {
    stored = false;
    log.error({ event: "billing.receipt_pdf_upload.failed", code: errorTag(uploadErr), requestId: await getRequestId() });
    // Don't throw fatal error if storage upload fails in test environments lacking storage bucket;
    // can continue to return signed URL / buffer if bucket error
  }

  // 5. Generate secure, time-limited signed URL (5-minute view link)
  let signedUrl = "";
  try {
    const signedResult = await getSignedUrl(
      {
        path: storagePath,
        expiresInSeconds: VIEW_LINK_TTL_SECONDS, // R-29 (05-10a): a view, the 300 s cap
        bucket: "prescriptions",
      },
      storageProvider
    );
    signedUrl = signedResult.signedUrl;
  } catch {
    // Fallback direct route url
    signedUrl = `/api/invoices/${payload.invoice_id}/receipt-pdf`;
  }

  return {
    signedUrl,
    storagePath,
    buffer,
    stored,
  };
}

/**
 * The receipt's payload from the database rows (V2-10 10-05, D-12: rendered on demand, never stored as the truth), read through the given client in the
 * tenant (a user client: RLS applies; the shared-link path passes the system client with the token's tenant). ONE builder for every receipt (the route,
 * the in-app view, Sign & Bill's post-commit receipt and the shared link), so they cannot disagree:
 *   1. the invoice with its clinic (name, address, phone, registration, GSTIN, zone and the 09C print settings: paper, letterhead mode, margins), patient,
 *      visit (doctor id), lines, payments and refunds in one embedded read;
 *   2. the doctor's name and qualifications from the doctor directory (the visit doctor's membership row), never a signed-in user's token metadata (09D A-12;
 *      "Clinician" when the row cannot be read).
 * Money by the rule of private.invoice_balance (`invoiceMoney`, proven equal by tests/billing/cancel-void-refund-db.spec.ts). Null when the invoice is not
 * in the tenant (or RLS hides it). A read error throws (the caller answers 500, never a wrong receipt).
 */
export async function compileReceiptPayload(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  tenantId: string,
  invoiceIdOrVisitId: string
): Promise<ReceiptPdfPayload | null> {
  // V2-14 14-02 (SEC-20): the id goes into a PostgREST `.or()` filter string; the public share path passes a token's
  // object id and the archive path a route id, so it is checked here once for both.
  if (!isUuid(invoiceIdOrVisitId)) return null;

  const invoiceRead = supabase // nosemgrep: postgrest-or-interpolation -- invoiceIdOrVisitId is isUuid-checked above
    .from("invoices")
    .select(
      "id, invoice_number, status, created_at, subtotal, discount, tax, total_amount, patient_id, visit_id," +
        " patient:patients!invoices_tenant_patient_fkey(id, full_name, age, sex, phone, address)," +
        " visit:visits!invoices_tenant_visit_fkey(doctor_id)," +
        " items:invoice_items!invoice_items_tenant_invoice_fkey(id, description, item_type, unit_price, quantity, total_price, created_at)," +
        " payments:payments!payments_tenant_invoice_fkey(id, amount, payment_method, reference_number, recorded_at)," +
        " refunds:invoice_refunds!invoice_refunds_tenant_invoice_fkey(id, amount, payment_method, kind, recorded_at)," +
        " clinic:tenants!invoices_tenant_id_fkey(id, name, address, phone, registration_number, gstin, logo_url, timezone, rx_paper_size," +
        " rx_letterhead_mode, letterhead_top_margin, letterhead_bottom_margin)"
    )
    .eq("tenant_id", tenantId)
    .or(`id.eq.${invoiceIdOrVisitId},visit_id.eq.${invoiceIdOrVisitId}`)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const { data: invoice, error: invoiceErr } = await invoiceRead;
  if (invoiceErr) throw new Error("receipt invoice could not be read");
  if (!invoice) return null;
  const tenant = invoice.clinic;

  let doctorInfo: { name: string; qualifications?: string | null; registration_no?: string | null } | null = null;
  const doctorId: string | null = invoice.visit?.doctor_id ?? null;
  if (doctorId) {
    const { data: doctorMember } = await supabase
      .from("memberships")
      .select("full_name, qualifications, medical_council_reg_no")
      .eq("tenant_id", tenantId)
      .eq("user_id", doctorId)
      .maybeSingle();
    doctorInfo = {
      name: doctorMember?.full_name || "Clinician",
      qualifications: doctorMember?.qualifications || null,
      registration_no: doctorMember?.medical_council_reg_no || null,
    };
  }

  const byTime = <T extends { recorded_at?: string; created_at?: string; id: string }>(a: T, b: T) =>
    (a.recorded_at ?? a.created_at ?? "").localeCompare(b.recorded_at ?? b.created_at ?? "") || a.id.localeCompare(b.id);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const items = [...((invoice.items ?? []) as any[])].sort(byTime);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const payments = [...((invoice.payments ?? []) as any[])].sort(byTime);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const refunds = [...((invoice.refunds ?? []) as any[])].sort(byTime).map((r: any) => ({
    id: r.id,
    amount: Number(r.amount),
    payment_method: r.payment_method,
    kind: r.kind,
    recorded_at: r.recorded_at,
  }));
  const money = invoiceMoney(invoice.total_amount, payments, refunds, invoice.status);
  const patient = invoice.patient;

  return {
    tenant_id: tenantId,
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number,
    receipt_number: `REC-${invoice.invoice_number}`,
    date: invoice.created_at,
    clinic: {
      name: tenant?.name || "Clinic",
      address: tenant?.address || null,
      phone: tenant?.phone || null,
      registration_number: tenant?.registration_number || null,
      gstin: tenant?.gstin || null,
      logo_url: tenant?.logo_url || null,
      timezone: tenant?.timezone || null,
    },
    patient: {
      full_name: patient?.full_name || "Patient",
      age: patient?.age || null,
      sex: patient?.sex || null,
      phone: patient?.phone || null,
      uhid: patient?.id ? patient.id.slice(0, 8).toUpperCase() : null,
      address: typeof patient?.address === "string" ? patient.address : null,
    },
    doctor: doctorInfo,
    items: items.map((it) => ({
      id: it.id,
      description: it.description,
      item_type: it.item_type,
      unit_price: Number(it.unit_price),
      quantity: Number(it.quantity),
      total_price: Number(it.total_price),
    })),
    subtotal: Number(invoice.subtotal),
    discount: Number(invoice.discount),
    tax: Number(invoice.tax),
    total_amount: Number(invoice.total_amount),
    payments: payments.map((p) => ({
      id: p.id,
      amount: Number(p.amount),
      payment_method: p.payment_method,
      reference_number: p.reference_number || null,
      recorded_at: p.recorded_at,
    })),
    refunds,
    total_paid: money.paidTotal,
    total_refunded: money.refundedTotal,
    balance_due: money.balanceDue,
    status: invoice.status,
    paper_size: tenant?.rx_paper_size === "A5" ? "A5" : "A4",
    letterhead_mode: tenant?.rx_letterhead_mode === "preprinted_letterhead" ? "preprinted_letterhead" : "blank_paper",
    letterhead_margins:
      tenant && Number.isFinite(tenant.letterhead_top_margin) && Number.isFinite(tenant.letterhead_bottom_margin)
        ? { top: Number(tenant.letterhead_top_margin), bottom: Number(tenant.letterhead_bottom_margin) }
        : null,
  };
}

/**
 * Compiles the receipt for an invoice (or visit) of the acting tenant and archives it, with an audit row.
 */
export async function compileAndArchiveReceiptPdf(
  ctx: ServiceContext,
  invoiceIdOrVisitId: string
): Promise<GenerateReceiptPdfResult | null> {
  const payload = await compileReceiptPayload(ctx.db, ctx.tenantId, invoiceIdOrVisitId);
  if (!payload) return null;
  return generateAndArchiveReceiptPdf(ctx, payload);
}

/**
 * True when the receipt of the invoice is already in storage (V2-07 07-04a F-7: a replayed Sign & Bill renders the receipt
 * only when the first call's post-commit step never got there). The path is the deterministic one `renderAndArchiveReceipt`
 * writes; any read failure counts as missing, so the receipt is rendered again (the upload overwrites).
 */
export async function receiptArchived(ctx: ServiceContext, invoiceId: string): Promise<boolean> {
  try {
    await downloadFile(
      { path: `${ctx.tenantId}/receipts/inv_${invoiceId}.pdf`, bucket: "prescriptions" },
      getStorageProviderForDb(ctx.db, "prescriptions")
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Public share-link path only (`features/sharing/system.ts` `renderSharedReceiptPdf`: the invoice id and tenant come
 * from a valid invoice token via the `share_token_object` RPC, 000020). There is no acting user,
 * so no audit row is written (the old code attempted one with actor "system", which never satisfied the uuid
 * column). CLQ-26 (D-12): rendered on demand and NOT uploaded; the link never serves the stored copy, and an unauthenticated view must not write
 * to Storage.
 */
export async function compileAndRenderSharedReceiptPdf(
  invoiceIdOrVisitId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  tenantId: string
): Promise<Buffer | null> {
  const payload = await compileReceiptPayload(supabase, tenantId, invoiceIdOrVisitId);
  if (!payload) return null;
  return renderReceiptBuffer(payload);
}

