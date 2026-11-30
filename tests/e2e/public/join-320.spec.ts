/**
 * `/join` re-checked at 320 px (V2-11 11-05; the page was restyled in 11-03): signed out, the missing-token and unknown-token states at 320 and 360
 * px are axe clean (0 serious/critical) with no horizontal scroll, and the page is `no-store` with no `Set-Cookie`. The pending-invitation path
 * is J-A2 (tests/e2e/auth/j-a2-invite.spec.ts). 0 retries.
 */
import { expect, test } from "../fixtures";
import { expectPublicHeaders, expectPublicPageClean, newToken } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

test("/join at 320 and 360 px: the refusal states are axe clean with no horizontal scroll", async ({ page, request }, testInfo) => {
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 640 });
    for (const [label, path] of [
      ["incomplete", "/join"],
      ["unknown", `/join?token=${newToken()}`],
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByRole("status")).toBeVisible();
      await expectPublicPageClean(page, testInfo, `join-${label}`);
    }
  }
  await expectPublicHeaders(request, "/join");
});
