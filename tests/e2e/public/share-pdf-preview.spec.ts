/**
 * CLQ-43 (bug 2): `/r/<token>` for a shared PDF shows page 1 as an image drawn on the server (`/api/r/<token>?preview=page1`), not a PDF iframe, which
 * phones (Android Chrome, iOS WebKit) and headless Chromium never drew: the patient saw an empty grey box. On every PR project (desktop Chromium,
 * Pixel 7, iPhone 15): the preview image is visible and decoded (natural width above 0, the server's 1000 px), "Download Official PDF" stays, there is
 * no iframe, axe is clean and nothing scrolls sideways. The preview keeps the link's gate: `image/png`, `no-store`, same-origin only, no cookie, no ids;
 * a revoked, an unknown or an image document's token gets the same bodiless 404. Synthetic data only (a hand-built one-page PDF). 0 retries.
 */
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { expectPublicPageClean, newToken, PER_TEST_ADDRESS, seedShareClinic, sha256, type ShareClinic } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });
test.use(PER_TEST_ADDRESS);

/**
 * A one-page A4 PDF with a dark bar and a few lines of Helvetica text (a standard font, not embedded, as React-PDF writes them), with a correct xref
 * table. Built by hand: Playwright's JSX runtime cannot drive React-PDF inside the test runner.
 */
function syntheticPdf(lines: string[]): Buffer {
  const esc = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`);
  const text = lines.map((l, i) => `BT /F1 ${i === 0 ? 22 : 13} Tf 56 ${760 - i * 28} Td (${esc(l)}) Tj ET`).join("\n");
  const content = `0.1 0.2 0.35 rg 56 790 483 18 re f\n0 0 0 rg\n${text}\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const WEBKIT_UNKNOWN_VIEWPORT_KEY = 'Viewport argument key "interactive-widget" not recognized and ignored.';

let clinic: ShareClinic;
let pdfToken: string;
let revokedPdfToken: string;
let invoiceToken: string;
let pdfTitle: string;

test.beforeAll(async () => {
  clinic = await seedShareClinic("PdfPreview");
  const admin = getAdminClient();
  const { data: patient } = await admin.from("patients").select("id").eq("tenant_id", clinic.tenantId).single().throwOnError();
  const patientId = (patient as { id: string }).id;
  const docId = crypto.randomUUID();
  const storagePath = `tenants/${clinic.tenantId}/patients/${patientId}/labs/${docId}.pdf`;
  const bytes = syntheticPdf(["Synthetic Referral Letter", "Synthetic Preview Clinic", "E2E synthetic reason for the preview"]);
  const { error } = await admin.storage.from("clinic-records").upload(storagePath, bytes, { contentType: "application/pdf", upsert: true });
  expect(error).toBeNull();
  pdfTitle = `Synthetic Letter ${docId.slice(0, 6)}`;
  await admin
    .from("patient_documents")
    .insert({
      id: docId,
      tenant_id: clinic.tenantId,
      patient_id: patientId,
      title: pdfTitle,
      original_filename: "letter.pdf",
      storage_path: storagePath,
      file_size_bytes: bytes.length,
      mime_type: "application/pdf",
      report_date: new Date().toISOString().slice(0, 10),
      uploaded_by: clinic.ownerId,
    })
    .throwOnError();
  pdfToken = newToken();
  revokedPdfToken = newToken();
  for (const [token, extra] of [
    [pdfToken, {}],
    [revokedPdfToken, { revoked_at: new Date().toISOString() }],
  ] as const) {
    await admin
      .from("document_share_tokens")
      .insert({
        tenant_id: clinic.tenantId,
        document_id: docId,
        resource_type: "patient_document",
        resource_id: docId,
        token_hash: sha256(token),
        created_by: clinic.ownerId,
        ...extra,
      } as never)
      .throwOnError();
  }

  // A receipt: the link renders the invoice's receipt on demand (never stored), and the preview draws its page 1.
  const { data: visit } = await admin
    .from("visits")
    .insert({ tenant_id: clinic.tenantId, patient_id: patientId, doctor_id: clinic.ownerId, origin_type: "walk_in", created_by: clinic.ownerId })
    .select("id")
    .single()
    .throwOnError();
  const { data: invoice } = await admin
    .from("invoices")
    .insert({
      tenant_id: clinic.tenantId,
      visit_id: (visit as { id: string }).id,
      patient_id: patientId,
      invoice_number: `SYN-PRV-${docId.slice(0, 8)}`,
      status: "issued",
    })
    .select("id")
    .single()
    .throwOnError();
  const invoiceId = (invoice as { id: string }).id;
  await admin
    .from("invoice_items")
    .insert({ tenant_id: clinic.tenantId, invoice_id: invoiceId, item_type: "consultation", description: "Synthetic consultation", unit_price: 300, quantity: 1 } as never)
    .throwOnError();
  invoiceToken = newToken();
  await admin
    .from("document_share_tokens")
    .insert({ tenant_id: clinic.tenantId, resource_type: "invoice", resource_id: invoiceId, token_hash: sha256(invoiceToken), created_by: clinic.ownerId } as never)
    .throwOnError();
});

test("@golden a shared PDF shows page 1 as a decoded image with the download button, on phones too", async ({ page, consoleErrors }, testInfo) => {
  await page.goto(`/r/${pdfToken}`);
  const doc = page.locator('[data-public-state="ok"]');
  await expect(doc.getByRole("heading", { level: 2 })).toHaveText(pdfTitle);
  const preview = doc.getByRole("img", { name: `${pdfTitle}, page 1` });
  await expect(preview).toBeVisible();
  // Decoded, not merely present: the browser drew the server's PNG (1000 px wide) and the box on screen has a real size.
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 15_000 }).toBe(1000);
  expect(await preview.evaluate((img: HTMLImageElement) => img.naturalHeight)).toBeGreaterThan(1000);
  const box = await preview.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(200);
  expect(box?.height ?? 0).toBeGreaterThan(200);
  await expect(page.getByTestId("share-document-preview-unavailable")).toHaveCount(0);
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Download Official PDF" })).toHaveAttribute("href", `/api/r/${pdfToken}?download=true`);
  await expectPublicPageClean(page, testInfo, "pdf-preview");
  // The one accepted message, Linux WebKit only, by exact text (as tests/e2e/smoke.spec.ts): the root viewport's `interactive-widget` key.
  expect(consoleErrors.filter((e) => e !== WEBKIT_UNKNOWN_VIEWPORT_KEY)).toEqual([]);
});

test("the preview keeps the link's gate: image/png, no-store, same-origin, no cookie; a receipt draws; revoked, unknown and image tokens get a bare 404", async ({ request }) => {
  const ok = await request.get(`/api/r/${pdfToken}?preview=page1`);
  expect(ok.status()).toBe(200);
  const headers = ok.headers();
  expect(headers["content-type"]).toBe("image/png");
  expect(headers["cache-control"]).toContain("no-store");
  expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["set-cookie"]).toBeUndefined();
  const body = await ok.body();
  expect(body.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");

  for (const token of [revokedPdfToken, newToken(), clinic.tokens.ok, clinic.tokens.expired]) {
    const res = await request.get(`/api/r/${token}?preview=page1`);
    expect(res.status()).toBe(404);
    expect((await res.body()).length).toBe(0);
    expect(res.headers()["cache-control"]).toContain("no-store");
  }
  // A receipt (rendered on demand from the invoice, then drawn): a real PNG behind the same headers.
  const receipt = await request.get(`/api/r/${invoiceToken}?preview=page1`);
  expect(receipt.status()).toBe(200);
  expect(receipt.headers()["content-type"]).toBe("image/png");
  expect(receipt.headers()["cache-control"]).toContain("no-store");
  const receiptPng = await receipt.body();
  expect(receiptPng.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(receiptPng.readUInt32BE(16)).toBe(1000); // IHDR width: the server's preview width

  // A prescription whose signed version is not archived yet: "being prepared", as its download answers.
  const pending = await request.get(`/api/r/${clinic.tokens.prescription}?preview=page1`);
  expect(pending.status()).toBe(503);
});
