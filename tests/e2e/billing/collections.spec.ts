/**
 * The collections register and the receipt on screen (V2-10 10-05; D-12 to D-14, P1-33, P2-10, PWA-12; threat T-10-08).
 *
 * - paging and filters: 55 payments and 1 refund today in a clinic of the test's own: page 1 has 50 rows ("Showing 1–50 of 56"), Next (a link carrying the
 *   keyset cursor) shows the other 6, Previous returns to the first 50; a method filter from "+ Filter" lands in the URL (`?method=upi`), narrows the rows
 *   and the totals, survives a reload, and its chip removes it; the CSV of the filter comes from the server (every row, `private, no-store`);
 * - the register at 360, 820 and 1280 px: no serious or critical axe violation, the rows in the table (≥ 1024) or the list (< 1024);
 * - the receipt: printed by the browser on the clinic's paper (A5 from the clinic's setting, A4 by default; `page.pdf` honours the `@page` rule) with the
 *   receipt's words only (the app around it is hidden, the print copy's text checked; Chromium's PDF of it has the clinic's page size); the PDF button falls back to Download PDF where the browser cannot share files (desktop Chromium),
 *   and the download is the receipt.
 * Desktop Chromium (page.pdf, the a11y widths). Synthetic data only. 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { uiSignIn } from "../support/password-journeys";
import { seedPatient, seedVisit, testTag } from "../support/m0-data";
import { seededUserPassword, seedTenantWithOwner } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";
import { pdfPageSizes, PAGE_A4, PAGE_A5 } from "../../helpers/pdf-text";
import { todayInTz } from "@/lib/datetime";

test.use({ storageState: { cookies: [], origins: [] } });
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "desktop-chrome", "page.pdf and the a11y widths run on desktop Chromium"));

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/** A clinic of the test's own (owner signed in on `page`): one bill with `payments` payments today (₹1..₹n; even ones UPI) and one ₹2 cash refund. */
async function seedRegister(page: Page, payments: number, paper: "A4" | "A5" = "A4", total = 5000) {
  const tag = testTag();
  const owner = await seedTenantWithOwner(`E2E Synthetic Ledger ${tag}`);
  const admin = getAdminClient();
  await admin.from("tenants").update({ rx_paper_size: paper, gstin: "29ABCDE1234F1Z5" }).eq("id", owner.tenantId).throwOnError();
  const name = `E2E Synthetic Ledger ${tag}`;
  const patient = await seedPatient(owner.tenantId, owner.userId, name);
  const visitId = await seedVisit({ tenantId: owner.tenantId, patientId: patient.id, doctorId: owner.userId, createdBy: owner.userId, status: "completed" });
  const number = `E2E-COLL-${tag}`;
  const { data: invoice } = await admin
    .from("invoices")
    .insert({ tenant_id: owner.tenantId, visit_id: visitId, patient_id: patient.id, invoice_number: number, subtotal: total, total_amount: total, status: "issued" })
    .select("id")
    .single()
    .throwOnError();
  await admin
    .from("invoice_items")
    .insert({ tenant_id: owner.tenantId, invoice_id: invoice!.id, item_type: "consultation", description: "Synthetic consultation", unit_price: total, quantity: 1, total_price: total })
    .throwOnError();
  const start = Date.parse(`${todayInTz("Asia/Kolkata")}T00:02:00+05:30`);
  await admin
    .from("payments")
    .insert(
      Array.from({ length: payments }, (_, i) => ({
        tenant_id: owner.tenantId,
        invoice_id: invoice!.id,
        amount: i + 1,
        payment_method: (i + 1) % 2 === 0 ? "upi" : "cash",
        recorded_by: owner.userId,
        recorded_at: new Date(start + i * 1000).toISOString(),
      })),
    )
    .throwOnError();
  await admin
    .from("invoice_refunds")
    .insert({ tenant_id: owner.tenantId, invoice_id: invoice!.id, amount: 2, payment_method: "cash", reason: "other", kind: "refund", recorded_by: owner.userId, command_id: crypto.randomUUID(), recorded_at: new Date(start + payments * 1000).toISOString() })
    .throwOnError();
  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  return { owner, name, number, invoiceId: invoice!.id as string };
}

const visibleRows = (page: Page) => page.locator("[data-collections-register] [data-collection-amount]").filter({ visible: true });

test("paging by cursor, a method filter in the URL that survives a reload, and the server-side CSV of the filter", async ({ page }) => {
  const s = await seedRegister(page, 55);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/billing/collections");
  const pages = page.getByRole("navigation", { name: "Collections pages" });
  await expect(pages.getByText("Showing 1–50 of 56")).toBeVisible();
  await expect(visibleRows(page)).toHaveCount(50);
  await expect(visibleRows(page).first()).toHaveText("−₹2");
  // Totals of the whole filter: Σ 1..55 = 1,540 collected, ₹2 refunded.
  await expect(page.locator('[data-collections-total="collected"]')).toContainText("₹1,540");
  await expect(page.locator('[data-collections-total="net"]')).toContainText("₹1,538");

  await pages.getByRole("link", { name: "Next" }).click();
  await expect(pages.getByText("Showing 51–56 of 56")).toBeVisible();
  await expect(page).toHaveURL(/[?&]cursor=[A-Za-z0-9_-]+/);
  // 10-06 (independent review 4): a cursor link carries the dates it was read in, and Next exists only while the read answers a next cursor.
  const day = todayInTz("Asia/Kolkata");
  await expect(page).toHaveURL(new RegExp(`[?&]from=${day}&to=${day}&`));
  await expect(visibleRows(page)).toHaveText(["₹6", "₹5", "₹4", "₹3", "₹2", "₹1"]);
  await expect(pages.getByRole("button", { name: "Next" })).toBeDisabled();
  await pages.getByRole("link", { name: "Previous" }).click();
  await expect(pages.getByText("Showing 1–50 of 56")).toBeVisible();
  await expect(visibleRows(page).first()).toHaveText("−₹2");

  // A method filter from "+ Filter": in the URL, rows and totals narrowed, kept by a reload, removed by its chip.
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByLabel("Method").selectOption("upi");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/[?&]method=upi\b/);
  await expect(pages.getByText("Showing 1–27 of 27")).toBeVisible();
  await expect(page.locator('[data-collections-total="net"]')).toContainText("₹756");
  await page.reload();
  await expect(page.locator('[data-filter-chip="method"]')).toHaveText(/Method: UPI/);
  await expect(visibleRows(page)).toHaveCount(27);

  // The CSV of the filter, from the server.
  const csvHref = await page.locator("[data-collections-csv]").getAttribute("href");
  expect(csvHref).toMatch(/^\/api\/billing\/collections\/csv\?/);
  expect(csvHref).toContain("method=upi");
  const csv = await page.request.get(csvHref!);
  expect(csv.status()).toBe(200);
  expect(csv.headers()["cache-control"]).toMatch(/private.*no-store|no-store.*private/);
  expect(csv.headers()["content-type"]).toContain("text/csv");
  const lines = (await csv.text()).split("\n");
  expect(lines.filter((l) => l.includes(`"${s.number}"`))).toHaveLength(27);
  expect(lines).toContain('"Net",756.00');

  await page.getByRole("button", { name: "Remove filter Method: UPI" }).click();
  await expect(page).not.toHaveURL(/method=/);
  await expect(pages.getByText("Showing 1–50 of 56")).toBeVisible();
});

test("10-06: the daily summary never exports or filters a cut list: past 1,000 movements it says so, and its CSV is the server's export of every row (audited, no phone)", async ({ page }) => {
  const s = await seedRegister(page, 1003, "A4", 600_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/billing/reports");
  const notice = page.locator("[data-collections-truncated]");
  await expect(notice).toContainText("Showing the newest 1,000 of 1,004 payments and refunds");
  const today = todayInTz("Asia/Kolkata");
  const link = page.locator("[data-collections-csv]");
  const href = await link.getAttribute("href");
  expect(href).toBe(`/api/billing/collections/csv?from=${today}&to=${today}`);
  const csv = await page.request.get(href!);
  expect(csv.status()).toBe(200);
  expect(csv.headers()["cache-control"]).toMatch(/private.*no-store|no-store.*private/);
  const lines = (await csv.text()).split("\n");
  expect(lines[0]).not.toContain("Phone");
  expect(lines.filter((l) => l.includes(`"${s.number}"`))).toHaveLength(1004);
  // L-4(a): the export wrote one audit row with the range and the row count only.
  const { data: audits } = await getAdminClient()
    .from("audit_logs")
    .select("metadata")
    .eq("tenant_id", s.owner.tenantId)
    .eq("action", "invoice.collections_export")
    .throwOnError();
  expect(audits).toEqual([{ metadata: { date_from: today, date_to: today, row_count: 1004, filter_keys: [] } }]);
});

test("the register at 360, 820 and 1280 px: no serious or critical axe violation", async ({ page }) => {
  await seedRegister(page, 3);
  for (const size of [
    { width: 360, height: 780 },
    { width: 820, height: 1180 },
    { width: 1280, height: 800 },
  ]) {
    await page.setViewportSize(size);
    await page.goto("/billing/collections");
    await expect(visibleRows(page)).toHaveCount(4);
    const result = await new AxeBuilder({ page }).withTags(TAGS).include("#main").analyze();
    const blocking = result.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`), `axe at ${size.width}px`).toEqual([]);
  }
});

for (const paper of ["A5", "A4"] as const) {
  test(`the receipt prints on the clinic's paper (${paper}) with the receipt's words only; the PDF falls back to Download PDF`, async ({ page }) => {
    const s = await seedRegister(page, 2, paper);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/billing/collections");
    await page.getByRole("button", { name: `Receipt of ${s.number}` }).filter({ visible: true }).first().click();
    const sheet = page.locator("[data-receipt-sheet]");
    await expect(sheet.locator("[data-receipt-ready]")).toBeVisible();
    await expect(sheet.locator('[data-receipt-view="screen"]')).toContainText("GSTIN: 29ABCDE1234F1Z5");
    await expect(page.locator("[data-receipt-print-root]")).toHaveAttribute("data-paper", paper);

    // The browser's print: the receipt alone (the app hidden), on the clinic's paper (the @page rule, and the page Chromium prints).
    const root = page.locator("[data-receipt-print-root]");
    await expect(root).toBeHidden();
    await page.emulateMedia({ media: "print" });
    await expect(root).toBeVisible();
    await expect(page.locator("[data-collections-register]")).toBeHidden();
    const printed = await root.innerText();
    expect(printed).toMatch(/receipt/i);
    expect(printed).toContain(s.number);
    expect(printed).toContain("−₹2");
    expect(printed).toContain("BALANCE DUE");
    expect(printed).toContain("GSTIN: 29ABCDE1234F1Z5");
    expect(await root.locator("style").textContent()).toContain(`size: ${paper} portrait`);
    const chromePdf = await page.pdf({ preferCSSPageSize: true, printBackground: false });
    await page.emulateMedia({ media: "screen" });
    await expect(root).toBeHidden();
    // Chromium sizes the page in whole CSS pixels (A5 prints as 420 x 594.96 pt): within one point of the paper.
    const want = paper === "A5" ? PAGE_A5 : PAGE_A4;
    for (const size of pdfPageSizes(chromePdf)) {
      expect(Math.abs(size.width - want.width), `width ${size.width}`).toBeLessThan(1);
      expect(Math.abs(size.height - want.height), `height ${size.height}`).toBeLessThan(1);
    }

    // Desktop Chromium cannot share files: the button is Download PDF, and the download is the receipt.
    const button = sheet.locator("[data-share-pdf]");
    await expect(button).toHaveAttribute("data-share-pdf", "download");
    await expect(button).toHaveText("Download PDF");
    const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
    // The name is this receipt's own number (testTag() can start with g-p when its six hex digits are all digits, so the
    // old hex-only pattern failed ~6 % of runs at random: V2-14 fix round).
    expect(download.suggestedFilename()).toBe(`Receipt-${s.number}.pdf`);
  });
}
