/**
 * Loading states for the pages 06-04a left without one (V2-06 06-04b; P1-28 M3 "loading for every route group";
 * 06-04a deviation 1): Today, Patients, a patient, the consult, the calendar and the
 * billing reports show the route skeleton during a slow client navigation, AND their full-page status codes are
 * unchanged by the new boundaries: a record that is not the caller's still answers 404 (journey-09's rule) and a role
 * redirect still answers 307 (the decisions run in the segment layouts above the boundaries). desktop-chrome.
 */
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { readRunData, storageStatePath } from "../support/run-data";
import AxeBuilder from "@axe-core/playwright";
import { clearSupabaseLatency, setSupabaseLatency } from "../support/latency";
import { clickNavLink, holdNavigation } from "./support/slow-navigation";
import { awaitHydrated } from "../support/hydrated";

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "status codes and navigation are width-independent");
});

async function status(page: Page, url: string): Promise<{ status: number; location: string | null }> {
  const res = await page.request.get(url, { maxRedirects: 0 });
  const location = res.headers()["location"];
  return { status: res.status(), location: location ? new URL(location, "http://x").pathname : null };
}

test.describe("full-page status codes are kept", () => {
  test.describe("owner of clinic A", () => {
    test.use({ storageState: storageStatePath("owner") });

    test("another clinic's patient and visit, an unknown id and a malformed id answer 404", async ({ page }) => {
      const { tenantB } = readRunData();
      for (const url of [
        `/patients/${tenantB.patientId}`,
        `/patients/${randomUUID()}`,
        "/patients/not-a-uuid",
        `/consultation/${tenantB.visitId}`,
        `/consultation/${randomUUID()}`,
        "/consultation/not-a-uuid",
      ]) {
        expect((await status(page, url)).status, url).toBe(404);
      }
      const own = readRunData().tenantA;
      expect((await status(page, `/patients/${own.patientId}`)).status).toBe(200);
      expect((await status(page, `/consultation/${own.visitId}`)).status).toBe(200);
    });
  });

  test.describe("doctor", () => {
    test.use({ storageState: storageStatePath("doctor") });
    test("/ redirects to Today with 307 (R-14); billing reports to Today with 307", async ({ page }) => {
      expect(await status(page, "/")).toEqual({ status: 307, location: "/today" });
      expect(await status(page, "/billing/reports")).toEqual({ status: 307, location: "/today" });
    });
  });

  test.describe("receptionist", () => {
    test.use({ storageState: storageStatePath("receptionist") });
    test("the retired queue and cabin addresses redirect to Today with 308 (R-14, next.config.ts)", async ({ page }) => {
      expect(await status(page, "/queue")).toEqual({ status: 308, location: "/today" });
      expect(await status(page, "/cabin")).toEqual({ status: 308, location: "/today" });
    });
  });
});

test.describe("the skeleton shows during a slow client navigation", () => {
  test.use({ storageState: storageStatePath("owner") });

  for (const [name, path, from] of [
    ["Today", "/today", "/patients"],
    ["Patients", "/patients", "/today"],
    ["Schedule", "/schedule", "/today"],
    ["Billing & Reports", "/billing/reports", "/today"],
  ] as const) {
    test(`${name} (${path})`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      const nav = await holdNavigation(page, path);
      await page.goto(from);
      await expect(page.getByRole("main")).toBeVisible();
      // 06-09e: wait for the page we start from to finish streaming (its own loading skeleton gone), so its content,
      // which can hold a link of the same name, is always on screen when
      // the nav link is clicked. Before, the click raced Today's render: locally (a busy shared stack) Today was still
      // its skeleton, on CI it had rendered, and the unscoped locator then matched two links (strict mode).
      await expect(page.getByRole("status", { name: "Loading" })).toHaveCount(0, { timeout: 15_000 });
      await clickNavLink(page, name, nav);
      await expect(page.getByRole("status", { name: "Loading" })).toBeVisible();
      nav.release();
      await page.waitForURL((url) => url.pathname === path);
      await expect(page.getByRole("status", { name: "Loading" })).toHaveCount(0, { timeout: 15_000 });
    });
  }

  test("a patient record's tab opened from the record (V2-11 11-02: tabs are sub-routes, not prefetched): the tab skeleton shows under the header while the tab's read is pending, then the tab", async ({ page, context }) => {
    const { tenantA } = readRunData();
    const record = `/patients/${tenantA.patientId}`;
    const path = `${record}/visits`;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(record);
    await expect(page.getByRole("main").getByRole("heading", { level: 1, name: tenantA.patientName })).toBeVisible();
    await awaitHydrated(page, "[data-profile-header]");
    // The record's layout answered once (header, counts, Overview); the Visits tab has one read of its own, made the slow one here.
    await setSupabaseLatency(context, 300, { serverExtra: { "POST /rest/v1/rpc/patient_history_page": 1_200 } });
    try {
      await page.evaluate(() => {
        const w = window as unknown as { __seen: { skeleton: number | null; tab: number | null } };
        w.__seen = { skeleton: null, tab: null };
        const look = () => {
          if (w.__seen.skeleton === null && document.querySelector('[role="status"][aria-label="Loading"] [data-route-skeleton="patient-tab"]')) w.__seen.skeleton = performance.now();
          if (w.__seen.tab === null && document.querySelector("[data-profile-history]")) w.__seen.tab = performance.now();
        };
        new MutationObserver(look).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      });
      await page.getByRole("navigation", { name: "Patient record" }).getByRole("link", { name: /^Visits/ }).click();
      await page.waitForURL((url) => url.pathname === path);
      await expect(page.locator("[data-profile-history]")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('[data-route-skeleton="patient-tab"]')).toHaveCount(0);
      // The header stayed on screen the whole time (the layout is not re-rendered by a tab switch).
      await expect(page.getByRole("main").getByRole("heading", { level: 1, name: tenantA.patientName })).toBeVisible();
      const seen = await page.evaluate(() => (window as unknown as { __seen: { skeleton: number | null; tab: number | null } }).__seen);
      expect(seen.skeleton, "the tab skeleton showed after the click").not.toBeNull();
      expect(seen.tab, "the tab showed").not.toBeNull();
      expect(seen.skeleton!, "the skeleton came before the tab").toBeLessThan(seen.tab!);
    } finally {
      clearSupabaseLatency();
    }
  });
});

/**
 * V2-09e 09E-06 (R-9, B-2): every main screen shows a skeleton of its own layout while its calls are pending: 1.5 s is added to every Supabase call
 * (workers: 1, so no other spec sees it; cleared after each test), the screen is entered by a client navigation, the skeleton is there (its kind is the
 * screen's), axe finds nothing on it, and the screen's content replaces it. At 360, 820 and 1280.
 */
const SKELETON_PAGES = [
  { name: "Today", path: "/today", from: "/patients", kind: "today" },
  { name: "Schedule", path: "/schedule", from: "/today", kind: "schedule" },
  { name: "Patients", path: "/patients", from: "/today", kind: "list" },
  // V2-11 11-02: the record is one read in its layout (no gap to fill under it); a tab with a read of its own (Visits) shows the tab skeleton under the header.
  { name: "a patient's Visits tab", path: () => `/patients/${readRunData().tenantA.patientId}/visits`, from: () => `/patients/${readRunData().tenantA.patientId}`, kind: "patient-tab" },
  { name: "Visits", path: "/visits", from: "/today", kind: "list" },
  { name: "Billing reports", path: "/billing/reports", from: "/today", kind: "list" },
  { name: "Settings, clinic", path: "/settings/clinic", from: "/today", kind: "settings" },
  // A billing page (CSP for Razorpay): a router navigation from a non-billing page becomes a full document load (proxy.ts, BillingDocumentGuard), so
  // its loading state is the streamed one: the settings fallback, then the plan's own, revealed as the server's calls answer.
  { name: "Settings, subscription", path: "/settings/plan", from: "/today", kind: "settings", document: true },
  { name: "Settings, developer", path: "/settings/integrations", from: "/today", kind: "settings" },
  { name: "Settings, privacy", path: "/settings/privacy", from: "/today", kind: "settings" },
  { name: "Team", path: "/settings/team", from: "/today", kind: "list" },
  { name: "Profile", path: "/profile", from: "/today", kind: "settings" },
  { name: "Referrals", path: "/referrals", from: "/today", kind: "list" },
] as const;

test.describe("every main screen shows its own skeleton while its calls are pending (300 ms and more per call)", () => {
  test.use({ storageState: storageStatePath("owner") });
  test.afterEach(() => clearSupabaseLatency());

  for (const width of [360, 820, 1280]) {
    for (const def of SKELETON_PAGES) {
      test(`${def.name} at ${width} px`, async ({ page, context }) => {
        test.setTimeout(120_000);
        const path = typeof def.path === "function" ? def.path() : def.path;
        await page.setViewportSize({ width, height: 900 });
        await page.goto(typeof def.from === "function" ? def.from() : def.from);
        await expect(page.getByRole("main")).toBeVisible();
        await expect(page.getByRole("status", { name: "Loading" })).toHaveCount(0, { timeout: 20_000 });
        if (def.kind !== "patient-tab") {
          // The loading boundary is prefetched before the click (see slow-navigation.ts: a prefetch still in flight at the click hides the skeleton); at 360 px
          // the link may be in the More sheet, so the prefetch is asked for explicitly and awaited.
          const prefetched = page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().headers()["next-router-prefetch"] !== undefined && r.request().headers()["next-router-segment-prefetch"] !== "/_tree", { timeout: 15_000 }).catch(() => null);
          await page.evaluate((href) => (window as unknown as { next: { router: { prefetch(h: string): void } } }).next.router.prefetch(href), path);
          await prefetched;
          await page.waitForTimeout(500);
        }
        // 09E-14a (flake, full lane: "No elements found for include" on Referrals at 1,280 px): at 0.7 s a one-call page keeps its skeleton for about 0.7 s, which the
        // visibility wait and the axe run can outlast on a loaded machine. A longer delay widens the window; the checks are the same.
        await setSupabaseLatency(context, 1_500);
        const fullDocument = "document" in def && def.document === true;
        const origin = await page.evaluate(() => performance.timeOrigin);
        await page.evaluate((href) => (window as unknown as { next: { router: { push(h: string): void } } }).next.router.push(href), path);
        const skeleton = page.locator(`[data-route-skeleton="${def.kind}"]`);
        // A streamed document holds a revealed boundary's content in a hidden template until React swaps it in (both skeletons are in the DOM for that
        // moment); the one on screen is the loading state the user sees. A client navigation has exactly one.
        await expect(fullDocument ? skeleton.filter({ visible: true }).first() : skeleton).toBeVisible({ timeout: 10_000 });
        // The skeleton's own region (the shell around it has its own axe specs).
        const axe = await new AxeBuilder({ page }).include('[role="status"][aria-label="Loading"]').analyze();
        expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`), "axe on the skeleton").toEqual([]);
        await page.waitForURL((url) => url.pathname === path);
        await expect(skeleton).toHaveCount(0, { timeout: 30_000 });
        await expect(page.getByRole("status", { name: /^Loading/ })).toHaveCount(0);
        // A billing page came in a document of its own; every other screen stayed in the same document (a client navigation).
        const loadedAs = (await page.evaluate(() => performance.timeOrigin)) === origin ? "same document" : "new document";
        expect(loadedAs).toBe(fullDocument ? "new document" : "same document");
      });
    }
  }
});
