/**
 * V2-12A 12A-02 (D-14): the public token links are limited per client address, 30 hits a minute across the pages and
 * their API routes (`public.token_ip`). In a real browser against the e2e server: 30 loads of a share link answer the
 * link's own page; the 31st answers 429 with `Retry-After` and the fixed "Too many requests" page (no token, clinic or
 * patient detail), axe-clean at 360, 820 and 1280 px; another address is unaffected.
 *
 * The client address is the platform's `x-forwarded-for` (set here per test to a synthetic RFC 3849 address, so the
 * run's other specs never share the bucket). Desktop only: nothing here depends on the device.
 */
import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "../fixtures";
import { E2E_BASE_URL } from "../support/app-env";
import { uniqueSyntheticIp } from "../../helpers/rate-limit";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

test("a share link opened 31 times in a minute from one address gets the fixed 429 page", async ({ page, browser }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "device-independent: desktop-chrome only");
  test.setTimeout(120_000);
  // The 31 loads stay inside one 60 s window.
  const left = 60 - ((Date.now() / 1000) % 60);
  if (left < 40) await page.waitForTimeout(Math.ceil(left * 1000) + 250);

  await page.setExtraHTTPHeaders({ "x-forwarded-for": uniqueSyntheticIp() });
  const token = randomBytes(24).toString("hex");
  for (let i = 1; i <= 30; i++) {
    const res = await page.goto(`/r/${token}`);
    expect(res?.status(), `load ${i}`).not.toBe(429);
  }

  const limited = await page.goto(`/reschedule/${token}`);
  expect(limited?.status()).toBe(429);
  const retryAfter = Number(limited?.headers()["retry-after"]);
  expect(retryAfter >= 1 && retryAfter <= 60).toBe(true);
  expect(limited?.headers()["cache-control"]).toBe("private, no-store");
  await expect(page.getByRole("heading", { level: 1, name: "Too many requests" })).toBeVisible();
  await expect(page.getByTestId("rate-limited")).toContainText("Please wait a minute and try again.");
  expect(await page.content()).not.toContain(token);

  for (const width of [360, 820, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    expect(result.violations, `axe at ${width}px`).toEqual([]);
  }

  // Another address is unaffected.
  const other = await browser.newContext({ storageState: { cookies: [], origins: [] }, extraHTTPHeaders: { "x-forwarded-for": uniqueSyntheticIp() } });
  const otherPage = await other.newPage();
  const ok = await otherPage.goto(`${E2E_BASE_URL}/r/${token}`);
  expect(ok?.status()).not.toBe(429);
  await other.close();
});
