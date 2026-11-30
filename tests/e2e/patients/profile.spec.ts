/**
 * The patient record (V2-11 11-02, D-3 to D-5): a clinic of the test's own (owner signed in) with one patient, three visits and two documents (one with a
 * live share link). Opening the record writes ONE `patient.view` audit row (database checked) however many tabs are opened after it; a deep link to the
 * Documents tab reloads to the same tab; the history's filter lives in the URL and survives a reload; voiding a document keeps it listed, struck, with the
 * reason, and revokes its share link (database checked; `/r/<token>` answers revoked). Axe (serious, critical) on every tab at 360, 820 and 1280 px on
 * desktop Chromium. Synthetic data only. 0 retries.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { awaitHydrated } from "../support/hydrated";
import { expectAxeClean, ownClinic, WIDTHS } from "../registers/support";

test.use({ storageState: { cookies: [], origins: [] } });

interface Seeded {
  patientId: string;
  documentIds: [string, string];
  token: string;
  name: string;
}

async function seedRecord(tenantId: string, ownerId: string, tag: string): Promise<Seeded> {
  const admin = getAdminClient();
  const name = `E2E Synthetic Profile ${tag}`;
  const { data: patient } = await admin
    .from("patients")
    .insert({ tenant_id: tenantId, full_name: name, phone: "+919000071001", sex: "female", age: 41, allergies: ["Synthetic Sulfa"], created_by: ownerId })
    .select("id")
    .single()
    .throwOnError();
  const patientId = patient!.id as string;
  const base = Date.now() - 3 * 24 * 60 * 60_000;
  await admin
    .from("visits")
    .insert(
      (["walk_in", "scheduled", "walk_in"] as const).map((origin, i) => ({
        tenant_id: tenantId,
        patient_id: patientId,
        doctor_id: ownerId,
        origin_type: origin,
        status: origin === "scheduled" ? "cancelled" : "completed",
        scheduled_at: origin === "scheduled" ? new Date(base + i * 60 * 60_000).toISOString() : null,
        reason_for_visit: `Synthetic reason ${i}`,
        created_by: ownerId,
        created_at: new Date(base + i * 60 * 60_000).toISOString(),
      })),
    )
    .throwOnError();
  const ids: string[] = [];
  for (const [i, title] of [`Synthetic CBC ${tag}`, `Synthetic X-ray ${tag}`].entries()) {
    const id = crypto.randomUUID();
    ids.push(id);
    await admin
      .from("patient_documents")
      .insert({
        id,
        tenant_id: tenantId,
        patient_id: patientId,
        title,
        original_filename: `doc-${i}.pdf`,
        storage_path: `tenants/${tenantId}/patients/${patientId}/labs/${id}.pdf`,
        file_size_bytes: 2048,
        mime_type: "application/pdf",
        report_date: new Date(base).toISOString().slice(0, 10),
        uploaded_by: ownerId,
        created_at: new Date(base + i * 1000).toISOString(),
      })
      .throwOnError();
  }
  const token = randomBytes(32).toString("hex");
  await admin
    .from("document_share_tokens")
    .insert({
      tenant_id: tenantId,
      document_id: ids[0],
      resource_type: "patient_document",
      resource_id: ids[0],
      token_hash: createHash("sha256").update(token, "utf8").digest("hex"),
      created_by: ownerId,
    })
    .throwOnError();
  return { patientId, documentIds: [ids[0], ids[1]], token, name };
}

async function viewRows(tenantId: string, patientId: string): Promise<number> {
  const { count } = await getAdminClient()
    .from("audit_logs")
    .select("id", { count: "exact", head: true })
    .eq("tenant_id", tenantId)
    .eq("action", "patient.view")
    .eq("entity_id", patientId);
  return count ?? 0;
}

const tabs = (page: Page) => page.getByRole("navigation", { name: "Patient record" });
const header = "[data-profile-header]";

test("@golden one patient.view row across tab switches; a deep link and a filter survive a reload; a void keeps the document and stops its link", async ({ page }) => {
  test.setTimeout(120_000);
  const { owner, tag } = await ownClinic(page, "Profile");
  const s = await seedRecord(owner.tenantId, owner.userId, tag);

  await page.goto(`/patients/${s.patientId}`);
  await awaitHydrated(page, header);
  await expect(page.getByRole("heading", { level: 1, name: s.name })).toBeVisible();
  await expect(page.locator("[data-profile-overview]")).toBeVisible();
  await expect.poll(() => viewRows(owner.tenantId, s.patientId)).toBe(1);

  // Tabs are links (sub-routes); switching them re-renders only the tab: no second view row.
  await tabs(page).getByRole("link", { name: /^Visits/ }).click();
  await expect(page).toHaveURL(new RegExp(`/patients/${s.patientId}/visits$`));
  await expect(page.locator("[data-history-visit]")).toHaveCount(3);
  await tabs(page).getByRole("link", { name: /^Documents/ }).click();
  await expect(page.locator("[data-document-row]")).toHaveCount(2);
  await tabs(page).getByRole("link", { name: /^Billing/ }).click();
  await expect(page.locator("[data-profile-billing]")).toBeVisible();
  await tabs(page).getByRole("link", { name: "Consent" }).click();
  await expect(page.locator("[data-profile-consent]")).toBeVisible();
  await tabs(page).getByRole("link", { name: "Overview" }).click();
  await expect(page.locator("[data-profile-overview]")).toBeVisible();
  expect(await viewRows(owner.tenantId, s.patientId), "one patient.view row for one opening, whatever the tabs").toBe(1);

  // A deep link to a tab reloads to the same tab.
  await page.goto(`/patients/${s.patientId}/documents`);
  await awaitHydrated(page, header);
  await page.reload();
  await awaitHydrated(page, header);
  await expect(tabs(page).getByRole("link", { name: /^Documents/ })).toHaveAttribute("aria-current", "page");
  await expect(page.locator("[data-document-row]")).toHaveCount(2);

  // The history's filter is in the URL and survives a reload.
  await page.goto(`/patients/${s.patientId}/visits?type=scheduled`);
  await awaitHydrated(page, header);
  await expect(page.locator("[data-history-visit]")).toHaveCount(1);
  await page.reload();
  await awaitHydrated(page, header);
  await expect(page.locator("[data-history-visit]")).toHaveCount(1);
  await expect(page.getByRole("group", { name: "Visit filters" }).getByText(/Appointment/)).toBeVisible();

  // Void a document: it stays listed, struck, with the reason; its share link stops.
  await page.goto(`/patients/${s.patientId}/documents`);
  await awaitHydrated(page, "[data-profile-documents]");
  const row = page.locator(`[data-document-row="${s.documentIds[0]}"]`);
  await row.getByRole("button", { name: /^Void/ }).click();
  const dialog = page.getByRole("dialog", { name: "Void document" });
  await dialog.getByLabel("Reason").fill("Uploaded to the wrong patient");
  await dialog.getByRole("button", { name: "Void document" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row.locator("[data-void-reason]")).toContainText("Uploaded to the wrong patient");
  const { data: doc } = await getAdminClient().from("patient_documents").select("voided_at, void_reason, storage_path").eq("id", s.documentIds[0]).single();
  expect(doc?.voided_at, "the void is stored").toBeTruthy();
  expect(doc?.storage_path, "the file is kept").toContain(s.documentIds[0]);
  const { data: tokens } = await getAdminClient().from("document_share_tokens").select("revoked_at").eq("document_id", s.documentIds[0]);
  expect(tokens?.every((t) => t.revoked_at !== null), "every share link of the voided document is revoked").toBe(true);
  await page.reload();
  await awaitHydrated(page, "[data-profile-documents]");
  await expect(page.locator(`[data-document-row="${s.documentIds[0]}"]`)).toHaveAttribute("data-voided", "true");
  await expect(page.locator(`[data-document-row="${s.documentIds[1]}"]`).getByRole("button", { name: /^Void/ })).toBeVisible();

  const publicPage = await page.context().newPage();
  await publicPage.goto(`/r/${s.token}`);
  await expect(publicPage.getByText(/expired or been revoked/)).toBeVisible();
  await publicPage.close();
});

test("every tab of the record is axe clean at 360, 820 and 1280 px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "axe at three widths runs on desktop Chromium");
  test.setTimeout(180_000);
  const { owner, tag } = await ownClinic(page, "ProfileAxe");
  const s = await seedRecord(owner.tenantId, owner.userId, tag);
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    for (const tab of ["", "/visits", "/documents", "/billing", "/consent"]) {
      await page.goto(`/patients/${s.patientId}${tab}`);
      await awaitHydrated(page, header);
      await expect(page.getByRole("heading", { level: 1, name: s.name })).toBeVisible();
      await expectAxeClean(page, `${tab || "/overview"} at ${size.width} px`);
    }
  }
});

// V2-11 11-07 (review I M-2): the upload keeps the details staff set (the v1 upload let them set all six): an imaging report marked abnormal, with
// its title, report date and notes, is stored as such (database row) and listed with them after a reload.
test("an upload stores the details set before it: imaging, abnormal, title, report date, notes", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "one browser is enough for the stored row; the tab's widths are in the axe test");
  test.setTimeout(120_000);
  const { owner, tag } = await ownClinic(page, "ProfileUpload");
  const s = await seedRecord(owner.tenantId, owner.userId, tag);
  await page.goto(`/patients/${s.patientId}/documents`);
  await awaitHydrated(page, "[data-profile-documents]");

  const details = page.locator("[data-upload-details]");
  await details.getByLabel("Title").fill(`E2E Synthetic Chest X-ray ${tag}`);
  await details.getByLabel("Type").selectOption("imaging");
  await details.getByRole("textbox", { name: "Report date", exact: true }).fill("03/11/2026");
  await details.getByRole("textbox", { name: "Report date", exact: true }).press("Tab");
  await details.getByRole("checkbox", { name: "Abnormal result" }).click();
  await details.getByLabel("Notes").fill("E2E synthetic: right lower zone opacity");
  const pdf = Buffer.from(`%PDF-1.4\n% E2EPROFILEUPLOAD${tag}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`);
  await page.locator("[data-file-drop] input[type=file]").setInputFiles([{ name: `e2e-xray-${tag}.pdf`, mimeType: "application/pdf", buffer: pdf }]);

  const title = `E2E Synthetic Chest X-ray ${tag}`;
  await expect(page.locator("[data-document-row]").filter({ hasText: title })).toHaveCount(1, { timeout: 30_000 });
  await expect
    .poll(async () => {
      const { data } = await getAdminClient()
        .from("patient_documents")
        .select("document_type, is_abnormal, report_date, notes")
        .eq("patient_id", s.patientId)
        .eq("title", title);
      return data ?? [];
    })
    .toEqual([{ document_type: "imaging", is_abnormal: true, report_date: "2026-11-03", notes: "E2E synthetic: right lower zone opacity" }]);
  // The details are cleared for the next file.
  await expect(details.getByLabel("Title")).toHaveValue("");
  await expect(details.getByLabel("Type")).toHaveValue("lab_report");

  await page.reload();
  await awaitHydrated(page, "[data-profile-documents]");
  const row = page.locator("[data-document-row]").filter({ hasText: title });
  await expect(row).toContainText("Imaging");
  await expect(row).toContainText("Abnormal");
});
