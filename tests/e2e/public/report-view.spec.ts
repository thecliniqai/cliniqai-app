/**
 * `/reports/view?token=` (V2-11 11-05, M4.7; T-11-09): every state of a shared patient-document link on the V2-06 parts, signed out, at 320,
 * 360, 820 and 1280 px (desktop Chromium; the phone projects at their own width): invalid, not found, a prescription token (another kind: not
 * found here), revoked and expired (Call clinic), clinic unavailable (nothing of the clinic), ok (the document's fields, the preview, the
 * download, Call clinic). axe 0 serious/critical and no horizontal scroll in every state; responses `no-store`, no `Set-Cookie`. 0 retries.
 */
import { expect, test } from "../fixtures";
import { asNewVisitor, expectPublicHeaders, expectPublicPageClean, newToken, PER_TEST_ADDRESS, seedShareClinic, widthsFor, type ShareClinic } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });
// V2-11 11-07: one synthetic client address per test (support.ts PER_TEST_ADDRESS); the state loops take a new one per visit.
test.use(PER_TEST_ADDRESS);

let full: ShareClinic;
let expired: ShareClinic;
test.beforeAll(async () => {
  full = await seedShareClinic("ReportA");
  expired = await seedShareClinic("ReportB", { expired: true });
});

const card = (page: import("@playwright/test").Page, state: string) => page.locator(`[data-public-state="${state}"]`);
const view = (token: string) => `/reports/view?token=${token}`;

test("every state of /reports/view at 320, 360, 820 and 1280 px: the state's fields only, axe clean, no horizontal scroll", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const states: Array<{ label: string; path: string; check: () => Promise<void> }> = [
    {
      label: "invalid",
      path: "/reports/view",
      check: async () => {
        await expect(card(page, "invalid").getByRole("heading", { level: 1 })).toHaveText("This link is not valid");
      },
    },
    {
      label: "not_found",
      path: view(newToken()),
      check: async () => {
        await expect(card(page, "not_found").getByRole("heading", { level: 1 })).toHaveText("Link expired or invalid");
        await expect(page.locator("[data-call-clinic]")).toHaveCount(0);
      },
    },
    {
      label: "other-kind",
      path: view(full.tokens.prescription),
      check: async () => {
        await expect(card(page, "not_found")).toBeVisible();
        await expect(page.locator("body")).not.toContainText(full.name);
      },
    },
    {
      label: "revoked",
      path: view(full.tokens.revoked),
      check: async () => {
        await expect(card(page, "revoked").getByRole("heading", { level: 1 })).toHaveText("Link revoked");
        await expect(page.getByRole("link", { name: "Call clinic" })).toHaveAttribute("href", `tel:${full.phone}`);
        await expect(page.locator("body")).not.toContainText(full.patientName);
      },
    },
    {
      label: "expired",
      path: view(full.tokens.expired),
      check: async () => {
        await expect(card(page, "expired").getByRole("heading", { level: 1 })).toHaveText("Link expired");
        await expect(page.getByRole("link", { name: "Call clinic" })).toHaveAttribute("href", `tel:${full.phone}`);
      },
    },
    {
      label: "clinic_unavailable",
      path: view(expired.tokens.ok),
      check: async () => {
        await expect(card(page, "clinic_unavailable")).toBeVisible();
        for (const hidden of [expired.name, expired.patientName, expired.docTitle, expired.phone]) await expect(page.locator("body")).not.toContainText(hidden);
      },
    },
    {
      label: "ok",
      path: view(full.tokens.ok),
      check: async () => {
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(full.name);
        const doc = card(page, "ok");
        await expect(doc.getByRole("heading", { level: 2 })).toHaveText(full.docTitle);
        await expect(doc).toContainText(full.patientName);
        await expect(page.getByRole("img", { name: full.docTitle })).toBeVisible();
        await expect(page.getByRole("link", { name: "Download Report" })).toBeVisible();
        await expect(page.getByRole("link", { name: "Call clinic" })).toHaveAttribute("href", `tel:${full.phone}`);
        for (const other of [expired.name, expired.patientName]) await expect(page.locator("body")).not.toContainText(other);
      },
    },
  ];
  for (const size of widthsFor(testInfo.project.name)) {
    if (size) await page.setViewportSize(size);
    for (const s of states) {
      await asNewVisitor(page);
      await page.goto(s.path);
      await s.check();
      await expectPublicPageClean(page, testInfo, `report-${s.label}`);
    }
  }
});

test("report view responses are no-store with no Set-Cookie", async ({ request }) => {
  for (const path of [view(full.tokens.ok), view(full.tokens.revoked), "/reports/view", view(expired.tokens.ok)]) await expectPublicHeaders(request, path);
});
