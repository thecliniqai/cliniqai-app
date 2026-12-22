/**
 * V2-06 06-09a: sign-out across tabs and devices (PWA_STRATEGY §4 D-5; T-06-03), on desktop Chromium, Pixel 7 and the
 * WebKit iPhone 15 (`@golden`). Each case uses a fresh synthetic nurse, so the shared seeded sessions are never ended.
 *
 * - M-TABS: signing out in one tab sends every other open tab of the device to `/login` within 2 s, with the patient
 *   gone from its screen (before 06-09a: the second tab kept the patient record on screen indefinitely, adversarial
 *   review A, M-2). And the tab that signs out is never sent away by a sign-out signal from another tab while its own
 *   server call is open (flaky M-TABS, CI run 51114021405: the device was left on /login with a live session).
 * - M-EVERYWHERE: "Sign out of all devices" never reports a success it did not get. With the app's sign-out route
 *   unreachable but GoTrue reachable, the browser client revokes every session and device 2 is signed out; with GoTrue
 *   unreachable too, this device is still signed out and the user is told the other devices are not (device 2 really
 *   is still signed in: the notice is the truth). Before 06-09a: a silent this-device-only sign-out (review A, M-1).
 * - IND L-6: a session that ended without `hardSignOut()` (here: its cookies are gone, as after the proxy's H-AUTH
 *   revocation or a reset's global sign-out) purges the device on arrival at `/login`, and other tabs leave.
 */
import type { Browser, Cookie, Page } from "@playwright/test";
import {
  authCookies,
  deviceState,
  expect,
  storageKeys,
  test,
  waitForServiceWorker,
} from "./fixtures";
import { readRunData } from "../support/run-data";
import {
  freshMember,
  guardedContext,
  otherDevice,
  uiSignIn,
  expectSignedOut,
} from "../support/password-journeys";
import { PARTIAL_SIGN_OUT_NOTICE } from "@/lib/auth/hard-sign-out";
import { AUTH_CHANNEL, SIGNOUT_TYPE } from "@/lib/pwa/auth-broadcast";

test.use({ storageState: { cookies: [], origins: [] } });

async function menuItem(page: Page, name: string) {
  await page.getByRole("button", { name: /^Account menu/ }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  return page.getByRole("menuitem", { name, exact: true });
}

/**
 * Proves the server ended the session, not only that this browser forgot it: the cookies captured before the sign-out,
 * replayed in a fresh context, no longer open a dashboard page.
 */
async function expectSessionRevoked(browser: Browser, cookies: Cookie[]) {
  const replay = await guardedContext(browser);
  await replay.context.addCookies(cookies);
  await replay.page.goto("/patients");
  await expect(replay.page).toHaveURL((url) => url.pathname === "/login");
  expect(replay.blocked).toEqual([]);
  await replay.context.close();
}

async function openPatient(page: Page) {
  const { patientId, patientName } = readRunData().tenantA;
  await page.goto(`/patients/${patientId}`);
  await expect(page.getByText(patientName).first()).toBeVisible();
}

test("M-TABS: signing out in one tab sends the other tab to /login within 2 s, patient gone @golden", async ({
  page,
  context,
  browser,
}) => {
  const user = await freshMember();
  await uiSignIn(page, user);
  await waitForServiceWorker(page);
  const tab2 = await context.newPage();
  await openPatient(tab2);
  const signedInCookies = await context.cookies();

  await (await menuItem(page, "Sign out")).click();
  const clicked = Date.now();
  await expect(tab2).toHaveURL((url) => url.pathname === "/login", {
    timeout: 2_000,
  });
  expect(
    Date.now() - clicked,
    "the second tab left within 2 s"
  ).toBeLessThanOrEqual(2_000);
  await expect(tab2.getByText(readRunData().tenantA.patientName)).toHaveCount(
    0
  );
  await page.waitForURL((url) => url.pathname === "/login");
  expect(await authCookies(context)).toEqual([]);
  await expectSessionRevoked(browser, signedInCookies);
  // The tab that heard the signal purged too (sessionStorage is per tab). Storage keys only: the /login purges may still
  // be running, and deviceState must not touch Cache Storage then (see storageKeys).
  expect((await storageKeys(tab2)).sessionKeys).toEqual([]);
});

// These cases intercept the app's own calls with page.route; on WebKit a worker-controlled page sends them past the
// route (fixtures.ts), so the worker is off here: the cases test the sign-out logic, not the worker.
test.describe("M-EVERYWHERE (no service worker: page.route must see the app's calls on every browser)", () => {
  test.use({ serviceWorkers: "block" });

  test("M-EVERYWHERE: route unreachable, GoTrue reachable: the browser client revokes every session; device 2 is signed out @golden", async ({
    page,
    context,
    browser,
  }) => {
    const user = await freshMember();
    await uiSignIn(page, user);
    const device2 = await otherDevice(browser, user);
    await page.route("**/auth/signout", (route) => route.abort("timedout"));

    await (await menuItem(page, "Sign out of all devices")).click();
    await page.waitForURL((url) => url.pathname === "/login");
    expect(
      new URL(page.url()).search,
      "no partial notice: every session was revoked"
    ).toBe("");
    await expect(page.getByText(PARTIAL_SIGN_OUT_NOTICE)).toHaveCount(0);
    expect(await authCookies(context)).toEqual([]);
    await expectSignedOut(device2.page);
    expect(device2.blocked).toEqual([]);
    await device2.context.close();
  });

  test("M-EVERYWHERE: neither the route nor GoTrue reachable: this device is signed out and the user is told; device 2 is not @golden", async ({
    page,
    context,
    browser,
  }) => {
    const user = await freshMember();
    await uiSignIn(page, user);
    const device2 = await otherDevice(browser, user);
    await page.route("**/auth/signout", (route) => route.abort("timedout"));
    await page.route("**/auth/v1/logout**", (route) => route.abort("timedout"));

    await (await menuItem(page, "Sign out of all devices")).click();
    await page.waitForURL(
      (url) =>
        url.pathname === "/login" &&
        url.searchParams.get("signout") === "partial"
    );
    await expect(page.getByText(PARTIAL_SIGN_OUT_NOTICE)).toBeVisible();
    expect(
      await authCookies(context),
      "this device is signed out anyway"
    ).toEqual([]);
    // The notice is the truth: the other device still has its session.
    await device2.page.goto("/patients");
    await expect(device2.page).toHaveURL((url) => url.pathname === "/patients");
    await device2.context.close();
  });

  // Flaky M-TABS (CI run 51114021405, pixel-7): the signing-out tab left for /login 20 ms into its POST /auth/signout, the
  // server logged the request "unfinished" before it reached GoTrue, and the device sat on /login with a live session and
  // its auth cookie. A sign-out signal had reached the signing-out tab (another tab's own exit, e.g. its idle timer or
  // session check, observed locally under CPU throttling) and the follow-the-other-tab path navigated it mid-call. The
  // server call is held here so the signal always lands while it is open.
  test("M-TABS: a sign-out signal from another tab while this tab signs out does not cut its server call short; no auth cookie is left @golden", async ({
    page,
    context,
    browser,
  }) => {
    const user = await freshMember();
    await uiSignIn(page, user);
    const tab2 = await context.newPage();
    await openPatient(tab2);
    const signedInCookies = await context.cookies();
    // This tab's sessionStorage is cleared by a purge, so it shows whether the tab started to leave when the signal came.
    await page.evaluate(
      ([channel, type]) => {
        sessionStorage.setItem("e2e.marker", "kept");
        const w = window as unknown as { __e2eMarkerAtSignal?: string | null };
        // Created after the app's own channel object, so the app's handler has run when this one hears the message.
        new BroadcastChannel(channel).addEventListener("message", (event: MessageEvent) => {
          const data = event.data as { type?: string; from?: string };
          if (data.type === type && data.from === "e2e-other-tab") w.__e2eMarkerAtSignal = sessionStorage.getItem("e2e.marker");
        });
      },
      [AUTH_CHANNEL, SIGNOUT_TYPE] as const,
    );
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const signOutSent = new Promise<void>((resolve) => (reached = resolve));
    await page.route("**/auth/signout", async (route) => {
      reached();
      await held;
      await route.continue().catch(() => undefined);
    });

    await (await menuItem(page, "Sign out")).click();
    await signOutSent;
    // The other tab followed this tab's signal; now it signs out too (what its own exit announces).
    await expect(tab2).toHaveURL((url) => url.pathname === "/login");
    await tab2.evaluate(
      ([channel, type]) => new BroadcastChannel(channel).postMessage({ type, from: "e2e-other-tab" }),
      [AUTH_CHANNEL, SIGNOUT_TYPE] as const,
    );
    // Before the fix this tab purged and navigated here, its POST still open ("left the page").
    const markerAtSignal = () =>
      page
        .evaluate(() => (window as unknown as { __e2eMarkerAtSignal?: string | null }).__e2eMarkerAtSignal)
        .catch(() => "left the page");
    await expect.poll(markerAtSignal).not.toBeUndefined();
    expect(await markerAtSignal(), "the signing-out tab did not start leaving while its server call was open").toBe("kept");
    release();
    await page.waitForURL((url) => url.pathname === "/login");
    expect(await authCookies(context)).toEqual([]);
    await expectSessionRevoked(browser, signedInCookies);
  });
});

test("IND L-6: a session ended without hardSignOut purges the device on arrival at /login; other tabs leave @golden", async ({
  page,
  context,
}) => {
  const user = await freshMember();
  await uiSignIn(page, user);
  await waitForServiceWorker(page);
  const tab2 = await context.newPage();
  await openPatient(tab2);
  await page.evaluate(async () => {
    localStorage.setItem("clinicos.pref.density", "compact");
    localStorage.setItem("recentPatient", "synthetic");
    await (
      await caches.open("rogue-cache")
    ).put("/api/patients", new Response("synthetic api"));
  });

  // The server ended the session (proxy revocation, reset sign-out): the cookies are gone, no hardSignOut ran.
  await context.clearCookies();
  // CI run 43724590429 (iphone-15, slow runner): with the cookies gone, the page's own session-status check (06-06; on
  // resume/focus when tab2 opened) answered 401 and sent this tab to /login while the goto below was starting, so
  // Playwright reported "interrupted by another navigation". Either route ends on /login, which is what this case
  // tests; only that specific interruption is tolerated, and the URL is still asserted.
  await page.goto("/patients").catch((error: unknown) => {
    if (!String(error).includes("is interrupted by another navigation")) throw error;
  });
  await expect(page).toHaveURL((url) => url.pathname === "/login");
  // Wait for the purges (this tab's on arrival, the other tab's before it leaves) WITHOUT touching Cache Storage: a read
  // racing them re-created, empty, the `rogue-cache` a purge had just deleted (deviceState's caches.open), and CI's read
  // in that window failed with WebKit's "TypeError: Internal error". The purge empties Cache Storage before storage.
  // Device preferences only (D-3); from 06-06 the install card's session count is one of them.
  await expect
    .poll(async () => (await storageKeys(page)).localKeys.filter((k) => k !== "clinicos.pref.signedInSessions"))
    .toEqual(["clinicos.pref.density"]);
  await expect(tab2).toHaveURL((url) => url.pathname === "/login", {
    timeout: 2_000,
  });
  const purged = await deviceState(page);
  expect(purged.cacheNames).not.toContain("rogue-cache");
  expect(purged.cacheUrls.filter((u) => u.endsWith(":/api/patients"))).toEqual([]);
  await expect(tab2.getByText(readRunData().tenantA.patientName)).toHaveCount(
    0
  );
});
