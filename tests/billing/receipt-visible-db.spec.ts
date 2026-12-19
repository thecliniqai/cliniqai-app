/**
 * CLQ-26: the receipt PDF was blank everywhere (in-app view, download, Sign & Bill's stored copy and the WhatsApp link). Its text layer was right, but the
 * embedded IBM Plex Sans subset (written by fontkit from WOFF2 files) had no glyph outlines, so nothing was drawn. These checks run the real paths against
 * the local stack and read the bytes each one hands out:
 *   - the archive (`compileAndArchiveReceiptPdf`): the returned bytes AND the object stored in Storage show the clinic, patient, amount and receipt number,
 *     and every glyph of the embedded font has an outline;
 *   - the WhatsApp link (`/api/r/<token>?download=true`): it never signs the stored copy (a stale or old-renderer object), it renders the receipt on demand
 *     without writing to Storage, and that PDF is visible too.
 * Synthetic data only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { compileAndArchiveReceiptPdf } from "@/features/billing/pdf/generator";
import { resolveSharedObject } from "@/features/sharing/system";
import { DOCUMENT_LINK_KINDS } from "@/features/sharing/public-links";
import { GET as getDocumentRoute } from "@/app/api/r/[token]/route";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { pdfInvisibleGlyphs, pdfText } from "../helpers/pdf-text";
import { publicTokenRequest } from "../helpers/rate-limit";
import { callCreateInvoice, createInvoiceArgs, seedVisit } from "../helpers/billing-commands";

const ITEMS = [{ item_type: "consultation", description: "Synthetic consultation", unit_price: 750, quantity: 1 }];
const CLINIC = "CI Receipt Visible Clinic";

let clinic: SeededTenant;
let invoiceId: string;
let invoiceNumber: string;

/** The stored object's identity and last write, as Storage lists it (null when absent). */
async function storedObject(path: string): Promise<{ id: string; updated_at: string } | null> {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const file = path.slice(path.lastIndexOf("/") + 1);
  const { data, error } = await getAdminClient().storage.from("prescriptions").list(dir, { search: file });
  if (error) throw new Error(error.message);
  const hit = (data ?? []).find((o) => o.name === file);
  return hit ? { id: hit.id as string, updated_at: hit.updated_at as string } : null;
}

function expectVisibleReceipt(pdf: Buffer): void {
  expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  const text = pdfText(pdf);
  expect(text).toContain(CLINIC);
  expect(text).toContain("Synthetic Billing Patient");
  expect(text).toContain("₹750");
  expect(text).toContain(invoiceNumber);
  expect(pdfInvisibleGlyphs(pdf)).toEqual([]);
}

beforeAll(async () => {
  clinic = await seedTenantWithOwner(CLINIC);
  const { visitId } = await seedVisit(clinic);
  const { data, error } = await callCreateInvoice(clinic.client, createInvoiceArgs(clinic, visitId, { p_items: ITEMS, p_discount: 0 }));
  expect(error).toBeNull();
  ({ invoice_id: invoiceId, invoice_number: invoiceNumber } = data as { invoice_id: string; invoice_number: string });
});

describe("receipt PDF is visible on every path (CLQ-26)", () => {
  it("the archived receipt: the returned bytes and the stored object are the same visible PDF", async () => {
    const receipt = await compileAndArchiveReceiptPdf(ctxFor(clinic), invoiceId);
    expect(receipt).not.toBeNull();
    expectVisibleReceipt(receipt!.buffer);

    const { data: stored, error } = await getAdminClient().storage.from("prescriptions").download(receipt!.storagePath);
    expect(error).toBeNull();
    const storedBytes = Buffer.from(await stored!.arrayBuffer());
    expect(storedBytes.equals(receipt!.buffer)).toBe(true);
    expectVisibleReceipt(storedBytes);
  });

  it("the WhatsApp link renders the receipt on demand (never the stored copy) and it is visible", async () => {
    const share = await clinic.client.rpc("create_share_token", { p_resource_type: "invoice", p_resource_id: invoiceId });
    expect(share.error).toBeNull();
    const token = (share.data as Array<{ token: string }>)[0].token;

    // A stored copy exists (archived here, so this test stands alone), yet the link does not sign it.
    const archived = await compileAndArchiveReceiptPdf(ctxFor(clinic), invoiceId);
    const before = await storedObject(archived!.storagePath);
    expect(before).not.toBeNull();
    expect(await resolveSharedObject(token, DOCUMENT_LINK_KINDS)).toBeNull();

    const res = await getDocumentRoute(publicTokenRequest(`http://localhost:3000/api/r/${token}?download=true`), { params: Promise.resolve({ token }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expectVisibleReceipt(Buffer.from(await res.arrayBuffer()));

    // The public view rendered on demand and wrote nothing: the stored object is the one archived above (same id, never updated).
    expect(await storedObject(archived!.storagePath)).toEqual(before);
  });
});
