/**
 * Live convergence (V2-09e 09E-04, R-18; B-11, B-12, B-13; "silent staleness" is High).
 *
 * Two screens of one clinic (a receptionist and the owner, signed in through the login UI) on a clinic of the test's own:
 * - delivered: B checks in; A shows it within 2 s with one board read and no state read (the signal carries its version);
 * - dropped: the broadcast frames to A are dropped by `page.routeWebSocket` while the channel stays joined (the badge says Live); the page clock is
 *   installed before load; A is unchanged until its clock passes 12 s, then shows the row after one state read and one board read;
 * - refused socket: the badge says "Reconnecting" and, once a beat has confirmed, "Updated N s ago"; the heartbeat keeps A current; when the socket
 *   is allowed again the badge returns to Live and one check runs;
 * - hidden tab: no state call while the clock advances 60 s; one at once when the tab is visible again;
 * (The badge's states are axe clean at 360, 820 and 1280 px: `tests/e2e/a11y/live-badge.spec.ts`.)
 * Synthetic data only. 0 retries: a case that only passes on retry is a defect.
 */
import type { Page } from "@playwright/test";
import { expect, test, routeLoopbackOnly } from "../fixtures";
import { E2E_BASE_URL } from "../support/app-env";
import { uiSignIn } from "../support/password-journeys";
import { ownClinic, visitStatusOf } from "../support/today-data";
import { countBoardRequests, countStateRequests, dropBroadcastFrames, openToday, rowInLane, rowOf, showLane } from "../support/today-page";
import { seededUserPassword } from "../../helpers/tenants";
import { getAdminClient } from "../../helpers/supabase-admin";

test.use({ storageState: { cookies: [], origins: [] } });

const HEARTBEAT_MS = 12_000;
const badge = (page: Page) => page.locator("[data-live-status]");

/** Joins a throwaway channel from the runner and leaves it: a join is what starts a stopped Realtime tenant (and its replication) again. */
async function joinOnce(client: ReturnType<typeof getAdminClient>): Promise<void> {
  const channel = client.channel(`e2e-join-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try {
    await new Promise<void>((resolve, reject) => {
      channel.subscribe((status) => {
        if (status === "SUBSCRIBED") resolve();
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") reject(new Error(`runner join: ${status}`));
      });
    });
  } finally {
    await client.removeChannel(channel);
  }
}

interface Pair {
  a: Page;
  b: Page;
  name: string;
  visitId: string;
  /** B checks the visit in (one click on its Check in button). */
  checkInOnB: () => Promise<void>;
  close: () => Promise<void>;
  blocked: string[];
}

/** A is the page of the test (the receptionist); B is the owner in a second context. `prepareA` runs before A loads (the clock, the socket rules). */
async function pair(page: Page, browser: import("@playwright/test").Browser, prepareA: (a: Page) => Promise<void> = async () => undefined): Promise<Pair> {
  const clinic = await ownClinic();
  const { visitId, name } = await clinic.seed();
  const blocked: string[] = [];
  const other = await browser.newContext({ baseURL: E2E_BASE_URL, serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
  await routeLoopbackOnly(other, blocked);
  const b = await other.newPage();
  await uiSignIn(b, { email: clinic.owner.email, password: seededUserPassword() });
  await openToday(b);
  await expect(badge(b)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
  await showLane(b, "Booked");

  await prepareA(page);
  await uiSignIn(page, { email: clinic.receptionist.email, password: seededUserPassword() });
  await openToday(page);
  return {
    a: page,
    b,
    name,
    visitId,
    checkInOnB: async () => {
      await expect(rowOf(b, name).getByRole("button", { name: `Check in ${name}` })).toBeVisible();
      await rowOf(b, name).getByRole("button", { name: `Check in ${name}` }).click();
      await expect.poll(() => visitStatusOf(visitId), { timeout: 20_000 }).toBe("waiting");
    },
    close: () => other.close(),
    blocked,
  };
}

test("@golden delivered: B checks in and A shows it within 2 s with one board read (B-11)", async ({ page, browser }) => {
  // Two UI sign-ins and two Realtime joins (about 6 s each on emulated WebKit, measured in a trace of the lane) take most of the default 30 s before the case measures anything.
  test.setTimeout(90_000);
  const p = await pair(page, browser);
  try {
    await expect(badge(p.a)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
    await showLane(p.a, "Booked");
    await expect(rowInLane(p.a, "booked", p.name)).toBeVisible();
    // A phone shows one lane at a time: A watches Waiting, where the row will arrive.
    await showLane(p.a, "Waiting");
    // 09E-14a (flake F6, the one unexplained iphone-15 failure of 09E-04): the first join after the stack was recycled (or after Realtime's idle shutdown) restarts the
    // replication of realtime.messages, and a change committed in the first moments after the join is never broadcast (tests/realtime/today-signals.spec.ts `joined`);
    // the heartbeat would find it within 12 s, which is not what this case measures. So first prove the path delivers: a harmless change to the visit (its length)
    // must reach A as a board read, tried again every 3 s until it does. Only then is the measured change made.
    const probe = countBoardRequests(p.a);
    const admin = getAdminClient();
    let minutes = 20;
    let lastProbe = 0;
    await expect
      .poll(
        async () => {
          if (probe.count() === 0 && Date.now() - lastProbe > 3_000) {
            lastProbe = Date.now();
            minutes = minutes === 20 ? 25 : 20;
            await admin.from("visits").update({ estimated_duration_minutes: minutes }).eq("id", p.visitId);
          }
          return probe.count();
        },
        { timeout: 24_000, intervals: [250], message: "a probe change reached A through Realtime" },
      )
      .toBeGreaterThan(0);
    // The 12 s heartbeat is a legitimate state read, and on a loaded machine the steps above can take most of 12 s: restart it. Hiding and showing the tab stops the
    // interval and starts a new one (and makes one check, which is made here, before the counting starts), so the whole measured part is within a few seconds of its start.
    const checks = countStateRequests(p.a);
    await p.a.evaluate(() => {
      for (const value of ["hidden", "visible"]) {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    await expect.poll(() => checks.count(), { intervals: [100], message: "the check made when the tab is visible again" }).toBeGreaterThan(0);
    await p.a.waitForTimeout(400);
    // Everything A does from here is counted: the signal's board read, and any state read (there must be none).
    const boardReads = countBoardRequests(p.a);
    const stateReads = countStateRequests(p.a);
    await p.checkInOnB();
    await expect(rowInLane(p.a, "waiting", p.name)).toBeVisible({ timeout: 2_000 });
    expect(boardReads.count(), "one board read").toBe(1);
    expect(stateReads.count(), "no state read: the signal carries the version").toBe(0);
  } finally {
    await p.close();
  }
  expect(p.blocked).toEqual([]);
});

test("@golden dropped: the broadcast never reaches A (the channel stays joined); A converges when its clock passes 12 s, after one state read and one board read, and rejoins the deaf channel (B-12, 10-P5)", async ({ page, browser }) => {
  // As in "delivered": two UI sign-ins and two joins take most of 30 s on a loaded machine (a local trace at load 18 on 8 cores: the case had
  // passed every step at 28 s and its context closed at 31.8 s).
  test.setTimeout(90_000);
  let drops!: Awaited<ReturnType<typeof dropBroadcastFrames>>;
  const p = await pair(page, browser, async (a) => {
    await a.clock.install();
    drops = await dropBroadcastFrames(a);
  });
  try {
    // The channel is joined and a check has confirmed the versions: the badge says Live although every signal will be dropped.
    await expect(badge(p.a)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
    await showLane(p.a, "Booked");
    await expect(rowInLane(p.a, "booked", p.name)).toBeVisible();
    const boardReads = countBoardRequests(p.a);
    const stateReads = countStateRequests(p.a);

    const droppedBefore = drops.dropped();
    await p.checkInOnB();
    // The signal was sent and dropped; give it time to prove it did not arrive. (A's installed clock still runs at wall speed: this window must
    // stay well inside A's 12 s beat.)
    // CI run 50462761943 (pixel-7): no frame at all reached A's socket in 10 s. The local Realtime stops its tenant connection 10 min after it
    // started and every 10 min after ("Rebalancing Tenant database connection for a closer region": the CLI's node region is `local`, the tenant's
    // `us-east-1`), and the replication of realtime.messages stops with it. Joined channels stay SUBSCRIBED; only the next join starts it again,
    // and a change committed before then is never broadcast. In that run the stop fell on this case's joins, 10 min after the shard's first one:
    // A's channel was deaf, not dropped. A heard nothing either way, which is what this case is about, but the wait needs a frame. So when none
    // came in 1.5 s, the runner joins a channel once (which starts a stopped tenant again) and a harmless change of the visit (its length) is made,
    // again every 1.5 s, until one's frame is dropped on A's socket.
    const admin = getAdminClient();
    let minutes = 20;
    let joined = false;
    let lastProbe = Date.now();
    await expect
      .poll(
        async () => {
          if (drops.dropped() === droppedBefore && Date.now() - lastProbe > 1_500) {
            if (!joined) {
              joined = true;
              await joinOnce(admin);
            }
            minutes = minutes === 20 ? 25 : 20;
            await admin.from("visits").update({ estimated_duration_minutes: minutes }).eq("id", p.visitId);
            lastProbe = Date.now();
          }
          return drops.dropped();
        },
        { timeout: 8_000, intervals: [250], message: "a signal of the clinic reached A's socket (and was dropped)" },
      )
      .toBeGreaterThan(droppedBefore);
    await p.a.waitForTimeout(500);
    await showLane(p.a, "Booked");
    await expect(rowInLane(p.a, "booked", p.name)).toBeVisible();
    expect(boardReads.count(), "nothing was read: the signal never arrived").toBe(0);
    expect(stateReads.count()).toBe(0);

    // A's clock passes 12 s: the heartbeat reads the versions, sees them move, and re-reads the board once.
    const joinsBefore = drops.joins();
    await p.a.clock.runFor(HEARTBEAT_MS + 1_000);
    await showLane(p.a, "Waiting");
    await expect(rowInLane(p.a, "waiting", p.name)).toBeVisible({ timeout: 10_000 });
    // The beat's state read, and (when the 2 s grace also fell inside the window) the rejoin's own join check, which learns nothing new.
    expect(stateReads.count(), "the beat's state read (and at most the rejoin's check)").toBeGreaterThanOrEqual(1);
    expect(stateReads.count()).toBeLessThanOrEqual(2);
    expect(boardReads.count(), "one board read").toBe(1);
    // 10-P5: no frame came within the grace after the check found the missed version: the channel is torn down and joined again (once), and the
    // new join's check moves nothing (no second board read).
    await p.a.clock.runFor(3_000);
    await expect.poll(() => drops.joins() - joinsBefore, { timeout: 10_000, message: "one rejoin of the deaf channel" }).toBe(1);
    await expect(badge(p.a)).toHaveAttribute("data-live-status", "live", { timeout: 10_000 });
    expect(boardReads.count(), "the rejoin re-read nothing").toBe(1);
  } finally {
    await p.close();
  }
  expect(p.blocked).toEqual([]);
});

test("refused socket: Reconnecting with the age, the heartbeat keeps A current, and on reconnect the badge returns to Live after one check", async ({ page, browser }) => {
  let allow = false;
  const p = await pair(page, browser, async (a) => {
    await a.clock.install();
    await a.routeWebSocket(/\/realtime\//, (ws) => {
      if (!allow) {
        void ws.close({ code: 1008, reason: "refused by the spec" });
        return;
      }
      const server = ws.connectToServer();
      ws.onMessage((m) => server.send(m));
      server.onMessage((m) => ws.send(m));
    });
  });
  try {
    // CLQ-40: "Reconnecting" shows once the first connection has had its grace (INITIAL_CONNECT_GRACE_MS, 5 s).
    await expect(badge(p.a)).toHaveAttribute("data-live-status", "reconnecting", { timeout: 15_000 });
    await expect(badge(p.a)).toHaveText("Reconnecting");
    const stateReads = countStateRequests(p.a);

    // One beat confirms the versions: the badge now says how old the confirmation is.
    await p.a.clock.runFor(HEARTBEAT_MS + 500);
    await expect(badge(p.a)).toContainText(/Reconnecting · Updated \d+ s ago/);

    // B checks in; the refused socket delivers nothing, the next beat does.
    await showLane(p.a, "Booked");
    await expect(rowInLane(p.a, "booked", p.name)).toBeVisible();
    await p.checkInOnB();
    await p.a.clock.runFor(HEARTBEAT_MS + 1_000);
    await showLane(p.a, "Waiting");
    await expect(rowInLane(p.a, "waiting", p.name)).toBeVisible({ timeout: 10_000 });

    // The socket is allowed again: the next rejoin joins, runs one check and the badge says Live.
    allow = true;
    const before = stateReads.count();
    await p.a.clock.runFor(40_000);
    await expect(badge(p.a)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
    expect(stateReads.count() - before, "the beats and one check on the rejoin").toBeGreaterThanOrEqual(1);
  } finally {
    await p.close();
  }
  expect(p.blocked).toEqual([]);
});

test("hidden tab: no state call while the clock advances 60 s; one at once when the tab is visible again (B-13)", async ({ page }) => {
  await page.clock.install();
  await uiSignIn(page, { email: (await ownClinic()).owner.email, password: seededUserPassword() });
  await openToday(page);
  await expect(badge(page)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
  const stateReads = countStateRequests(page);
  const setVisibility = (state: "hidden" | "visible") =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);

  await setVisibility("hidden");
  await page.clock.runFor(60_000);
  expect(stateReads.count(), "no state call while hidden").toBe(0);

  await setVisibility("visible");
  await expect.poll(() => stateReads.count(), { timeout: 10_000 }).toBe(1);
});
