/**
 * `/r/<token>` (V2-11 11-05, M4.7; T-11-09): every state of a shared-document link on the V2-06 parts, signed out.
 * - tracer (@golden, every project): an expired clinic's prescription link at 320 px shows the verification state (SUB-D6) and is axe clean;
 *   the revoked link shows "Link revoked" with Call clinic (`tel:` the clinic's number);
 * - every state (invalid, not found, revoked, expired, clinic unavailable, restricted, ok document, ok prescription not archived) at 320, 360,
 *   820 and 1280 px (desktop Chromium; the phone projects at their own width): the state's card, the fields that state shows and no other
 *   (the patient's name only on ok), axe 0 serious/critical, no horizontal scroll;
 * - a token of clinic A never shows clinic B (and the other way round);
 * - the responses are `no-store` with no `Set-Cookie`.
 * Synthetic data only; 0 retries.
 */
import { expect, test } from "../fixtures";
import { asNewVisitor, expectPublicHeaders, expectPublicPageClean, newToken, PER_TEST_ADDRESS, seedShareClinic, widthsFor, type ShareClinic } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });
// V2-11 11-07: one synthetic client address per test (support.ts PER_TEST_ADDRESS); the state loops take a new one per visit.
test.use(PER_TEST_ADDRESS);

let full: ShareClinic;
let expired: ShareClinic;
test.beforeAll(async () => {
  full = await seedShareClinic("ShareA");
  expired = await seedShareClinic("ShareB", { expired: true });
});

const card = (page: import("@playwright/test").Page, state: string) => page.locator(`[data-public-state="${state}"]`);

test("@golden tracer: an expired clinic's prescription at 320 px shows the verification state; a revoked link says revoked with Call clinic", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(`/r/${expired.tokens.prescription}`);
  const restricted = card(page, "restricted");
  await expect(restricted).toBeVisible();
  await expect(restricted.getByRole("heading", { level: 1 })).toHaveText(expired.name);
  await expect(page.getByTestId("share-verification-status")).toHaveText("Valid prescription");
  await expect(restricted).toContainText(expired.doctorName);
  await expect(restricted).toContainText(expired.registration);
  await expect(page.locator("body")).not.toContainText(expired.patientName);
  await expectPublicPageClean(page, testInfo, "restricted");

  await page.goto(`/r/${full.tokens.revoked}`);
  const revoked = card(page, "revoked");
  await expect(revoked.getByRole("heading", { level: 1 })).toHaveText("Link revoked");
  const call = revoked.getByRole("link", { name: "Call clinic" });
  await expect(call).toHaveAttribute("href", `tel:${full.phone}`);
  await expect(page.locator("body")).not.toContainText(full.patientName);
  await expect(page.locator("body")).not.toContainText(full.docTitle);
  await expectPublicPageClean(page, testInfo, "revoked");
});

test("every state of /r at 320, 360, 820 and 1280 px: the state's fields only, axe clean, no horizontal scroll", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const states: Array<{ label: string; path: string; check: () => Promise<void> }> = [
    {
      label: "invalid",
      path: "/r/not-a-token",
      check: async () => {
        await expect(card(page, "invalid").getByRole("heading", { level: 1 })).toHaveText("This link is not valid");
        await expect(page.locator("[data-call-clinic]")).toHaveCount(0);
      },
    },
    {
      label: "not_found",
      path: `/r/${newToken()}`,
      check: async () => {
        await expect(card(page, "not_found").getByRole("heading", { level: 1 })).toHaveText("Link not found");
        await expect(page.locator("[data-call-clinic]")).toHaveCount(0);
      },
    },
    {
      label: "revoked",
      path: `/r/${full.tokens.revoked}`,
      check: async () => {
        await expect(card(page, "revoked")).toContainText("expired or been revoked");
        await expect(page.getByRole("link", { name: "Call clinic" })).toHaveAttribute("href", `tel:${full.phone}`);
        await expect(page.locator("body")).not.toContainText(full.patientName);
      },
    },
    {
      label: "expired",
      path: `/r/${full.tokens.expired}`,
      check: async () => {
        await expect(card(page, "expired").getByRole("heading", { level: 1 })).toHaveText("Link expired");
        await expect(page.getByRole("link", { name: "Call clinic" })).toHaveAttribute("href", `tel:${full.phone}`);
        await expect(page.locator("body")).not.toContainText(full.patientName);
      },
    },
    {
      label: "clinic_unavailable",
      path: `/r/${expired.tokens.ok}`,
      check: async () => {
        await expect(card(page, "clinic_unavailable").getByRole("heading", { level: 1 })).toHaveText("This clinic's online services are unavailable.");
        await expect(page.locator("body")).not.toContainText(expired.name);
        await expect(page.locator("body")).not.toContainText(expired.patientName);
        await expect(page.locator("body")).not.toContainText(expired.docTitle);
      },
    },
    {
      label: "restricted",
      path: `/r/${expired.tokens.prescription}`,
      check: async () => {
        await expect(card(page, "restricted")).toContainText(expired.registration);
        await expect(page.getByText("Download Official PDF")).toHaveCount(0);
        await expect(page.locator("body")).not.toContainText(expired.patientName);
      },
    },
    {
      label: "ok",
      path: `/r/${full.tokens.ok}`,
      check: async () => {
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(full.name);
        const doc = card(page, "ok");
        await expect(doc.getByRole("heading", { level: 2 })).toHaveText(full.docTitle);
        await expect(doc).toContainText(full.patientName);
        await expect(doc.getByRole("img", { name: full.docTitle })).toBeVisible();
        await expect(page.getByRole("link", { name: "Download Official PDF" })).toBeVisible();
        await expect(page.getByRole("link", { name: "Call clinic" })).toHaveAttribute("href", `tel:${full.phone}`);
        await expect(page.locator("body")).toContainText(full.address);
      },
    },
    {
      label: "prescription-pending",
      path: `/r/${full.tokens.prescription}`,
      check: async () => {
        await expect(page.getByTestId("share-document-unavailable")).toHaveText("This prescription is being prepared. Please try again shortly.");
        await expect(page.getByText("Download Official PDF")).toHaveCount(0);
      },
    },
  ];
  for (const size of widthsFor(testInfo.project.name)) {
    if (size) await page.setViewportSize(size);
    for (const s of states) {
      await asNewVisitor(page);
      await page.goto(s.path);
      await s.check();
      await expectPublicPageClean(page, testInfo, s.label);
    }
  }
});

test("a token of one clinic never shows the other clinic; public responses are no-store with no Set-Cookie", async ({ page, request }) => {
  await page.goto(`/r/${full.tokens.ok}`);
  await expect(card(page, "ok")).toBeVisible();
  for (const other of [expired.name, expired.patientName, expired.docTitle, expired.phone]) await expect(page.locator("body")).not.toContainText(other);

  await page.goto(`/r/${expired.tokens.prescription}`);
  await expect(card(page, "restricted")).toBeVisible();
  for (const other of [full.name, full.patientName, full.docTitle, full.phone]) await expect(page.locator("body")).not.toContainText(other);

  for (const path of [`/r/${full.tokens.ok}`, `/r/${full.tokens.revoked}`, "/r/not-a-token", `/r/${expired.tokens.prescription}`]) {
    await expectPublicHeaders(request, path);
  }
});
