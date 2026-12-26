/**
 * Live convergence (V2-09e 09E-04, R-18; B-11, B-12, B-13; "silent staleness" is High).
 *
 * Two screens of one clinic (a receptionist and the owner, signed in through the login UI) on a clinic of the test's own:
 * - delivered: B checks in; A shows it within 2 s with one board read and no state read (the signal carries its version);
 * - dropped: the broadcast frames to A are dropped by `page.routeWebSocket` while the channel stays joined (the badge says Live); the page clock is
 *   installed before load; A is unchanged until its clock passes 12 s (the beat of a channel that has delivered nothing yet), then shows the row after one state read and one board read;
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
import { joinOnce, recordBroadcasts } from "../support/realtime-tenant";

test.use({ storageState: { cookies: [], origins: [] } });

const HEARTBEAT_MS = 12_000;
const badge = (page: Page) => page.locator("[data-live-status]");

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

/**
 * The measured part of "delivered", once: A has the row in Booked and the channel delivers (a probe proves it), B checks in, A shows the row within 2 s with
 * one board read and no state read.
 *
 * `stopped` is the one answer that is not about the product: Realtime itself stopped between the probe and the check-in. CI run 51805391117 (pixel-7): A's
 * socket got the probe's frame, sent nothing and received nothing after it, and A read no board for the 2.4 s until the end: the signal was lost, not late,
 * and no read was slow. The CLI's Realtime ends its tenant 600 s after it started (`support/realtime-tenant.ts`), and the check-in came 600 s after the shard's
 * first join. It is told from a lost signal by asking the same open channel: a stopped tenant delivers NO later change either, until somebody joins; a
 * channel that lost one signal delivers the next. And A's own connection must have stayed as it was from the probe until the signals are back: had A's socket
 * or channel dropped and joined again, the silence and its end would be A's, not Realtime's. So a single lost signal, a late one, a dropped channel, or a slow
 * read all fail the case.
 */
async function delivered(p: Pair, frames: Awaited<ReturnType<typeof recordBroadcasts>>): Promise<"shown" | "stopped"> {
  const admin = getAdminClient();
  let minutes = 20;
  const touch = async () => {
    minutes = minutes === 20 ? 25 : 20;
    await admin.from("visits").update({ estimated_duration_minutes: minutes }).eq("id", p.visitId).throwOnError();
  };
  await expect(badge(p.a)).toHaveAttribute("data-live-status", "live", { timeout: 20_000 });
  await showLane(p.a, "Booked");
  await expect(rowInLane(p.a, "booked", p.name)).toBeVisible();
  // A phone shows one lane at a time: A watches Waiting, where the row will arrive.
  await showLane(p.a, "Waiting");
  // 09E-14a (flake F6): the first join after the stack was recycled (or after Realtime's idle shutdown) restarts the replication of realtime.messages, and a
  // change committed in the first moments after the join is never broadcast (tests/realtime/today-signals.spec.ts `joined`); the heartbeat finds it within 12 s,
  // which is not what this case measures. So first prove the path delivers: a harmless change to the visit (its length) must reach A as a board read, tried again
  // every 3 s until it does. Only then is the measured change made.
  const probe = countBoardRequests(p.a);
  let lastProbe = 0;
  await expect
    .poll(
      async () => {
        if (probe.count() === 0 && Date.now() - lastProbe > 3_000) {
          lastProbe = Date.now();
          await touch();
        }
        return probe.count();
      },
      { timeout: 24_000, intervals: [250], message: "a probe change reached A through Realtime" },
    )
    .toBeGreaterThan(0);
  const connection = frames.changes().length;
  // The heartbeat is a legitimate state read, and on a loaded machine the steps above can take most of 12 s: restart it. Hiding and showing the tab stops the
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
  const heard = frames.signals().length;
  await p.checkInOnB();
  // B has done its part and leaves: its own live core would find a stopped Realtime too and join again, which starts it for A as well (seen: 2 s after the
  // check-in), and the silence below would then look like one lost signal.
  const left = p.b.goto("about:blank").catch(() => undefined);
  try {
    await expect(rowInLane(p.a, "waiting", p.name)).toBeVisible({ timeout: 2_000 });
  } catch (late) {
    if (frames.signals().length > heard) throw late; // the signal came: the screen was slow
    await touch();
    await p.a.waitForTimeout(2_000);
    if (frames.signals().length > heard) throw late; // the channel is alive: one signal was lost or late
    await joinOnce(admin);
    await expect
      .poll(async () => (await touch(), await p.a.waitForTimeout(500), frames.signals().length), { timeout: 10_000, message: "a join brings the same channel's signals back: Realtime had stopped" })
      .toBeGreaterThan(heard);
    expect(frames.changes().slice(connection), "A's own socket and channel never changed: only Realtime was silent (else the signal was lost by A's connection)").toEqual([]);
    return "stopped";
  }
  expect(boardReads.count(), "one board read").toBe(1);
  expect(stateReads.count(), "no state read: the signal carries the version").toBe(0);
  await left;
  return "shown";
}

test("@golden delivered: B checks in and A shows it within 2 s with one board read (B-11)", async ({ page, browser }) => {
  // Two UI sign-ins and two Realtime joins (about 6 s each on emulated WebKit, measured in a trace of the lane) take most of the default 30 s before the case measures anything.
  test.setTimeout(150_000);
  const run = async (a: Page): Promise<"shown" | "stopped"> => {
    let frames!: Awaited<ReturnType<typeof recordBroadcasts>>;
    const p = await pair(a, browser, async (prepared) => {
      frames = await recordBroadcasts(prepared);
    });
    try {
      return await delivered(p, frames);
    } finally {
      await p.close();
      expect(p.blocked).toEqual([]);
    }
  };
  if ((await run(page)) === "shown") return;
  test.info().annotations.push({ type: "realtime-stopped", description: "the local Realtime's 10-minute stop fell on the check-in; measured again on a fresh tenant" });
  // The tenant has just started again: its next stop is 10 minutes away, so this answer is final.
  await page.context().clearCookies();
  await page.goto("about:blank");
  expect(await run(page)).toBe("shown");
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
    await expect(badge(p.a)).toHaveAttribute("data-live-status", "reconnecting");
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
