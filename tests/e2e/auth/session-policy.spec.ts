/**
 * Session policy on Supabase Free (V2-11 11-04; D-8, AUTH-09, FT-06; T-11-04). The local stack's GoTrue calls the Custom Access
 * Token hook on every refresh; the sessions are moved back in time in the local database (tests/helpers/session-time-travel.ts)
 * and the browser's access token is marked expired so the next navigation refreshes it through the proxy:
 *   - a session created 15 days ago: the refresh is refused and the next navigation lands on /login;
 *   - a session whose last refresh is 8 days old: the same;
 *   - a session inside both limits (13 days, refreshed 6 days ago) keeps working.
 * Synthetic data only. 0 retries.
 */
import type { BrowserContext } from "@playwright/test";
import { expect, test } from "../fixtures";
import { ownClinic } from "../registers/support";
import { timeTravelSessions } from "../../helpers/session-time-travel";

test.use({ storageState: { cookies: [], origins: [] } });

const AUTH_COOKIE = /^sb-[a-z0-9-]+-auth-token(?:\.(\d+))?$/;
const CHUNK = 3180;

/** Rewrites the @supabase/ssr session cookie with `expires_at` in the past, so the proxy refreshes the session on the next request. */
async function expireAccessToken(context: BrowserContext): Promise<void> {
  const cookies = (await context.cookies()).filter((c) => AUTH_COOKIE.test(c.name) && !c.name.includes("code-verifier"));
  expect(cookies.length).toBeGreaterThan(0);
  const base = cookies[0]!.name.replace(/\.\d+$/, "");
  const ordered = cookies.sort((a, b) => Number(AUTH_COOKIE.exec(a.name)?.[1] ?? 0) - Number(AUTH_COOKIE.exec(b.name)?.[1] ?? 0));
  const raw = ordered.map((c) => c.value).join("");
  const json = raw.startsWith("base64-") ? Buffer.from(raw.slice(7), "base64url").toString("utf8") : decodeURIComponent(raw);
  const session = JSON.parse(json) as { expires_at: number };
  session.expires_at = Math.floor(Date.now() / 1000) - 120;
  const encoded = `base64-${Buffer.from(JSON.stringify(session), "utf8").toString("base64url")}`;
  const template = ordered[0]!;
  await context.clearCookies({ name: AUTH_COOKIE });
  const parts = encoded.length <= CHUNK ? [encoded] : Array.from({ length: Math.ceil(encoded.length / CHUNK) }, (_, i) => encoded.slice(i * CHUNK, (i + 1) * CHUNK));
  await context.addCookies(
    parts.map((value, i) => ({
      name: parts.length === 1 ? base : `${base}.${i}`,
      value,
      domain: template.domain,
      path: template.path,
      expires: template.expires,
      httpOnly: template.httpOnly,
      secure: template.secure,
      sameSite: template.sameSite,
    })),
  );
}

for (const [label, shift] of [
  ["created 15 days ago", { createdDaysAgo: 15, refreshedDaysAgo: 0 }],
  ["idle 8 days", { createdDaysAgo: 9, refreshedDaysAgo: 8 }],
] as const) {
  test(`a session ${label}: the refresh is refused and the next navigation lands on /login`, async ({ page, context }) => {
    test.setTimeout(90_000);
    const { owner } = await ownClinic(page, "SessionPolicy");
    // Leave the app first: the sign-in lands on Today in a new document (CLQ-6), whose own session check would notice the
    // refused session and move to /login itself, aborting the navigation under test (same class as `switchUser`).
    await page.goto("about:blank");
    expect(timeTravelSessions(owner.userId, shift)).toBeGreaterThanOrEqual(1);
    await expireAccessToken(context);
    await page.goto("/patients");
    await page.waitForURL((url) => url.pathname === "/login", { timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  });
}

test("a session inside both limits (13 days old, refreshed 6 days ago) keeps working after a refresh", async ({ page, context }) => {
  test.setTimeout(90_000);
  const { owner } = await ownClinic(page, "SessionPolicyOk");
  // Leave the app first, as the two tests above: the sign-in lands on Today in a new document (CLQ-6), whose own work after the cookie rewrite
  // (its session check and refresh) can abort the navigation under test (CI run 50476767993, pixel-7: page.goto net::ERR_ABORTED, passed on retry).
  await page.goto("about:blank");
  expect(timeTravelSessions(owner.userId, { createdDaysAgo: 13, refreshedDaysAgo: 6 })).toBeGreaterThanOrEqual(1);
  await expireAccessToken(context);
  await page.goto("/patients");
  await expect(page).toHaveURL(/\/patients$/);
  await expect(page.locator("[data-patients-register]")).toBeVisible();
});
