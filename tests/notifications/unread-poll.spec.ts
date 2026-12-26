/** When the bell reads the unread count, with a fake clock (`components/notifications/unread-poll.ts`). */
import { describe, expect, it } from "vitest";
import { SIGNAL_DELAY_MS, startUnreadPoll, UNREAD_INTERVAL_MS, UNREAD_MIN_GAP_MS } from "@/components/notifications/unread-poll";

function harness(visible = true) {
  let now = 1_000_000;
  const timers = new Set<{ at: number; fn: () => void }>();
  const reads: number[] = [];
  const state = { visible };
  const start = now;
  const poll = startUnreadPoll({
    now: () => now,
    isVisible: () => state.visible,
    schedule: (fn, ms) => {
      const timer = { at: now + ms, fn };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    read: () => reads.push(now - start),
  });
  return {
    poll,
    reads,
    pending: () => timers.size,
    setVisible: (value: boolean) => {
      state.visible = value;
      poll.visibilityChanged();
    },
    advance: (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due);
        now = due.at;
        due.fn();
      }
      now = end;
    },
  };
}

describe("the unread count", () => {
  it("is read when the page opens and every 2 minutes after: 31 reads an hour, not 120", () => {
    const h = harness();
    expect(h.reads).toEqual([0]);
    h.advance(60 * 60_000);
    expect(h.reads).toHaveLength(31);
    expect(h.reads[1]).toBe(UNREAD_INTERVAL_MS);
  });

  it("a hidden tab never reads, and reads at once when it is visible again", () => {
    const h = harness();
    h.setVisible(false);
    expect(h.pending()).toBe(0);
    h.poll.moved();
    h.advance(3 * 24 * 60 * 60_000);
    expect(h.reads).toEqual([0]);
    h.setVisible(true);
    expect(h.reads).toHaveLength(2);
  });

  it("a tab opened in the background reads nothing until it is shown", () => {
    const h = harness(false);
    h.advance(UNREAD_INTERVAL_MS * 3);
    expect(h.reads).toEqual([]);
    h.setVisible(true);
    expect(h.reads).toHaveLength(1);
  });

  it("switching away and back within a minute costs nothing, and the next read stays where it was", () => {
    const h = harness();
    h.advance(10_000);
    h.setVisible(false);
    h.advance(10_000);
    h.setVisible(true);
    expect(h.reads).toEqual([0]);
    h.advance(UNREAD_INTERVAL_MS - 20_000);
    expect(h.reads).toEqual([0, UNREAD_INTERVAL_MS]);
  });

  it("a live change brings the read forward, a few seconds after it", () => {
    const h = harness();
    h.advance(UNREAD_MIN_GAP_MS + 1_000);
    h.poll.moved();
    h.advance(SIGNAL_DELAY_MS - 1);
    expect(h.reads).toEqual([0]);
    h.advance(1);
    expect(h.reads).toEqual([0, UNREAD_MIN_GAP_MS + 1_000 + SIGNAL_DELAY_MS]);
  });

  it("a busy clinic (a change every second) reads once a minute, no more", () => {
    const h = harness();
    for (let i = 0; i < 600; i++) {
      h.poll.moved();
      h.advance(1_000);
    }
    expect(h.reads).toHaveLength(11);
    for (let i = 1; i < h.reads.length; i++) expect(h.reads[i] - h.reads[i - 1]).toBeGreaterThanOrEqual(UNREAD_MIN_GAP_MS);
  });

  it("a change just before the tab was hidden is not forgotten: the count is read at the end of the gap, not of the interval", () => {
    const h = harness();
    h.advance(10_000);
    h.poll.moved();
    h.setVisible(false);
    h.advance(5_000);
    h.setVisible(true);
    h.advance(UNREAD_MIN_GAP_MS - 15_000 - 1);
    expect(h.reads).toEqual([0]);
    h.advance(1);
    expect(h.reads).toEqual([0, UNREAD_MIN_GAP_MS]);
    // The read answered it: the next is an interval away again.
    h.setVisible(false);
    h.setVisible(true);
    h.advance(UNREAD_INTERVAL_MS - 1);
    expect(h.reads).toHaveLength(2);
  });

  it("a change that arrives while the tab is hidden counts the same", () => {
    const h = harness();
    h.advance(10_000);
    h.setVisible(false);
    h.poll.moved();
    expect(h.pending(), "nothing is read while hidden").toBe(0);
    h.advance(5_000);
    h.setVisible(true);
    h.advance(UNREAD_MIN_GAP_MS - 15_000);
    expect(h.reads).toEqual([0, UNREAD_MIN_GAP_MS]);
  });

  it("stop ends it", () => {
    const h = harness();
    h.poll.stop();
    h.poll.moved();
    h.advance(UNREAD_INTERVAL_MS * 2);
    expect(h.reads).toEqual([0]);
    expect(h.pending()).toBe(0);
  });
});
