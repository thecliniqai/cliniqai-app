/**
 * Own writes (V2-09e 09E PR 2, PO option A; migration 000134): a command's answer carries the clinic versions its own transaction produced, and the device that
 * saved hands them to the live core with the board it wrote the answer into.
 * - own signal: the receptionist checks a visit in; the signals of that commit reach the page (counted on the socket) and the board is NOT read again
 *   (the lane row `save.R.check-in` measures the same: one call, `check_in_visit`);
 * - interleaved (two devices): the owner checks Y in on a second browser while A's channel drops every broadcast and A's state checks fail (so nothing
 *   but the own-write rule can make A read); A then checks X in. A's answer carries a version two past A's board, so the write between (the owner's) is
 *   not in A's data: A reads the board and shows Y in Waiting. A rule that took the own version as the board's basis would swallow the owner's change.
 * Both cases wait for a signal on a page's socket. The CLI's Realtime stops its tenant connection every 10 min (`support/realtime-tenant.ts`); a channel
 * joined before the stop stays SUBSCRIBED and hears nothing, and a commit before the next join is never broadcast. CI run 51532520930 (pixel-7): the
 * stop fell between this case's join and its check-in, 10 min after the shard's first join, and no frame reached the page in 15 s. So:
 * - own signal: the check-in is measured on the frames that carry its own versions (read back through the page's session); when none came in 5 s,
 *   the tenant was stopped: nothing was read for it, the runner joins once (which starts the tenant again) and a second visit is checked in;
 * - interleaved: when the owner's signals reach A's socket in 1.5 s no further, the runner joins once and makes a harmless change of Y (its length),
 *   again every 1.5 s, until a frame is dropped on A's socket (the convergence spec's probe).
 * Synthetic data only, a clinic of the test's own. 0 retries: a case that only passes on retry is a defect.
 */
import type { Page } from "@playwright/test";
import { expect, test, routeLoopbackOnly } from "../fixtures";
import { E2E_BASE_URL } from "../support/app-env";
import { uiSignIn } from "../support/password-journeys";
import { ownClinic, visitStatusOf } from "../support/today-data";
import { countBoardRequests, dropBroadcastFrames, openToday, rowInLane, rowOf, showLane } from "../support/today-page";
import { seededUserPassword } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";
import { joinOnce, recordBroadcasts } from "../support/realtime-tenant";

test.use({ storageState: { cookies: [], origins: [] } });

const badge = (page: Page) => page.locator("[data-live-status]");

/** The clinic's versions as this page's session reads them (`GET /api/live/state` with the page's cookies; not a request of the page). */
async function liveVersions(page: Page): Promise<Record<string, number>> {
  const response = await page.request.get("/api/live/state");
  expect(response.status(), "the live state of the page's session").toBe(200);
  return ((await response.json()) as { versions: Record<string, number> }).versions;
}

/** Whether `done` holds within `ms` (checked every 100 ms). */
async function within(page: Page, ms: number, done: () => boolean): Promise<boolean> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await page.waitForTimeout(100);
  return done();
}

async function checkIn(page: Page, name: string, visitId: string): Promise<void> {
  await showLane(page, "Booked");
  await rowOf(page, name).getByRole("button", { name: `Check in ${name}` }).click();
  await expect.poll(() => visitStatusOf(visitId), { timeout: 20_000 }).toBe("waiting");
}

test("own signal: a check-in's own signals reach the page and the board is not read again", async ({ page }) => {
  test.setTimeout(60_000);
  const clinic = await ownClinic();
  // The second visit is checked in only when the Realtime tenant was stopped under the first check-in (see the header).
  const visits = [await clinic.seed(), await clinic.seed()];
  const frames = await recordBroadcasts(page);
  await uiSignIn(page, { email: clinic.receptionist.email, password: seededUserPassword() });
  await openToday(page);
  await expect(badge(page)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
  await showLane(page, "Booked");
  for (const v of visits) await expect(rowInLane(page, "booked", v.name)).toBeVisible();
  await page.waitForLoadState("networkidle");

  const boardReads = countBoardRequests(page);
  let heard: (typeof visits)[number] | null = null;
  for (const [attempt, v] of visits.entries()) {
    await checkIn(page, v.name, v.visitId);
    // The versions this commit produced (nothing else writes in this clinic). A check-in moves two domains (queue, schedule): both signals arrive on
    // this page's channel.
    const own = await liveVersions(page);
    const ownSignals = () => ["queue", "schedule"].every((domain) => frames.signals().some((s) => s.domain === domain && s.version === own[domain]));
    if (await within(page, 5_000, ownSignals)) {
      heard = v;
      break;
    }
    expect(boardReads.count(), "an own write whose signals never came re-reads nothing").toBe(0);
    if (attempt === visits.length - 1) break;
    test.info().annotations.push({ type: "realtime-tenant-stopped", description: `no own signal in 5 s (frames ${frames.count()}): the runner joins once` });
    await joinOnce(getAdminClient());
  }
  expect(heard, "the check-in's own signals reached the page").not.toBeNull();
  // Longer than the core's coalescing (400 ms) and a board read: a re-read would have been sent by now.
  await page.waitForTimeout(1_500);
  await showLane(page, "Waiting");
  await expect(rowInLane(page, "waiting", heard!.name)).toBeVisible();
  expect(boardReads.count(), "the own signal re-reads nothing: the answer is already on the board").toBe(0);
});

test("interleaved: another device's write that came between is not swallowed by the own write; A reads and shows it", async ({ page, browser }) => {
  // Two UI sign-ins and two Realtime joins (about 6 s each on emulated WebKit) before anything is measured.
  test.setTimeout(90_000);
  const clinic = await ownClinic();
  const x = await clinic.seed();
  const y = await clinic.seed();
  const blocked: string[] = [];
  const other = await browser.newContext({ baseURL: E2E_BASE_URL, serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
  await routeLoopbackOnly(other, blocked);
  try {
    const b = await other.newPage();
    await uiSignIn(b, { email: clinic.owner.email, password: seededUserPassword() });
    await openToday(b);
    await showLane(b, "Booked");
    await expect(rowInLane(b, "booked", y.name)).toBeVisible();

    // A: every broadcast is dropped (the channel stays joined); once its board is on screen its state checks fail too. Nothing but its own answer can make it read.
    const drops = await dropBroadcastFrames(page);
    await uiSignIn(page, { email: clinic.receptionist.email, password: seededUserPassword() });
    await openToday(page);
    await expect(badge(page)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
    await showLane(page, "Booked");
    await expect(rowInLane(page, "booked", x.name)).toBeVisible();
    await expect(rowInLane(page, "booked", y.name)).toBeVisible();
    await page.waitForLoadState("networkidle");
    let refusedChecks = 0;
    await page.route("**/api/live/state", (route) => {
      refusedChecks += 1;
      return route.abort("connectionreset");
    });

    // The owner checks Y in: its signals never reach A.
    const dropsBefore = drops.dropped();
    await checkIn(b, y.name, y.visitId);
    const admin = getAdminClient();
    let minutes = 20;
    let joined = false;
    let lastProbe = Date.now();
    await expect
      .poll(
        async () => {
          if (drops.dropped() === dropsBefore && Date.now() - lastProbe > 1_500) {
            if (!joined) {
              joined = true;
              await joinOnce(admin);
            }
            minutes = minutes === 20 ? 25 : 20;
            await admin.from("visits").update({ estimated_duration_minutes: minutes }).eq("id", y.visitId);
            lastProbe = Date.now();
          }
          return drops.dropped() - dropsBefore;
        },
        { timeout: 15_000, intervals: [250], message: "the owner's signals were sent and dropped" },
      )
      .toBeGreaterThan(0);
    await page.waitForTimeout(600);
    await expect(rowInLane(page, "booked", y.name), "A has not heard of the owner's check-in").toBeVisible();

    // A checks X in. Its answer's queue version is two past A's board: the owner's write is not on A's board, so A reads it.
    const boardReads = countBoardRequests(page);
    await checkIn(page, x.name, x.visitId);
    await showLane(page, "Waiting");
    await expect(rowInLane(page, "waiting", y.name), "the owner's change arrives on A").toBeVisible({ timeout: 5_000 });
    await expect(rowInLane(page, "waiting", x.name)).toBeVisible();
    expect(boardReads.count(), "A read its board (the own write did not count for the write between)").toBeGreaterThanOrEqual(1);
    // Every signal to A was dropped and every state check A made (if a heartbeat fell in the window) was refused: the read came from the own answer.
    test.info().annotations.push({ type: "refused-state-checks", description: String(refusedChecks) });
  } finally {
    await other.close();
  }
  expect(blocked).toEqual([]);
});
