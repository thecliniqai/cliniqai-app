/**
 * When the bell reads the unread count (pure, every dependency injected: `tests/notifications/unread-poll.spec.ts` runs it with a fake clock).
 *
 * - once when the page opens, then every {@link UNREAD_INTERVAL_MS} while the tab is visible;
 * - sooner when the clinic's live versions moved ({@link UnreadPoll.moved}: a check-in, a reschedule, a bill; most notices are written with one of those),
 *   {@link SIGNAL_DELAY_MS} after it, so the read is not in front of the person's next save (the browser runs server actions one at a time);
 * - never twice within {@link UNREAD_MIN_GAP_MS}, however many signals arrive, and never while the tab is hidden; a tab that is visible again reads at
 *   once when its number is older than that gap, and at the end of the gap when the clinic changed while it was hidden or just before.
 *
 * The worst case: a notice that moves no version (a patient's WhatsApp reply, a lab report, a message that failed) shows up to
 * {@link UNREAD_INTERVAL_MS} late.
 */
export const UNREAD_INTERVAL_MS = 120_000;
export const UNREAD_MIN_GAP_MS = 60_000;
export const SIGNAL_DELAY_MS = 5_000;

export interface UnreadPollDeps {
  now: () => number;
  isVisible: () => boolean;
  /** Runs `fn` once after `ms`; returns the cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
  read: () => void;
}

export interface UnreadPoll {
  /** The clinic's versions moved. */
  moved(): void;
  /** The tab became visible or hidden (read `isVisible`). */
  visibilityChanged(): void;
  stop(): void;
}

export function startUnreadPoll(deps: UnreadPollDeps): UnreadPoll {
  let lastRead: number | null = null;
  let pending: { at: number; cancel: () => void } | null = null;
  let stopped = false;
  /** The clinic changed since the last read: kept while the tab is hidden, so the return does not wait out the whole interval. */
  let changed = false;

  const cancel = () => {
    pending?.cancel();
    pending = null;
  };
  const readNow = () => {
    cancel();
    if (stopped || !deps.isVisible()) return;
    lastRead = deps.now();
    changed = false;
    deps.read();
    readAt(lastRead + UNREAD_INTERVAL_MS);
  };
  /** Reads at `at`, or sooner when a read is already due before it. */
  function readAt(at: number): void {
    if (stopped || !deps.isVisible() || (pending && pending.at <= at)) return;
    cancel();
    pending = { at, cancel: deps.schedule(readNow, Math.max(0, at - deps.now())) };
  }

  readNow();
  return {
    moved: () => {
      changed = true;
      readAt(Math.max(deps.now() + SIGNAL_DELAY_MS, (lastRead ?? -Infinity) + UNREAD_MIN_GAP_MS));
    },
    visibilityChanged: () => {
      if (!deps.isVisible()) return cancel();
      if (lastRead === null || deps.now() - lastRead >= UNREAD_MIN_GAP_MS) readNow();
      else readAt(lastRead + (changed ? UNREAD_MIN_GAP_MS : UNREAD_INTERVAL_MS));
    },
    stop: () => {
      stopped = true;
      cancel();
    },
  };
}

const listeners = new Set<() => void>();

/** The live provider's side: the clinic's versions moved. The bell sits in the top bar, outside the provider. */
export function announceLiveChange(): void {
  listeners.forEach((l) => l());
}

export function onLiveChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
