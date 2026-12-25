import { emptyVersions, LIVE_DOMAINS, type LiveDomain, type LiveSnapshot, type Versions } from "./domains";

/**
 * Live convergence, the rules (V2-09e 09E-04, R-18): pure, with every dependency injected (the `createTodayLive` pattern of 08-03a), so
 * `tests/live/live-core.spec.ts` runs it with a fake clock and no browser.
 *
 * What a device knows: `seen`, the highest version it has learned for each domain, from any source (a Realtime signal, `GET /api/live/state`).
 * What a query knows: its basis, the `seen` it had when its fetch STARTED (a lower bound of what the data holds: at most one extra re-read, never
 * a missed one, research 2.1), or the versions the page read before it read the data (hydration). A version above a query's basis in one of its
 * domains means the data may be older than the database:
 *   - an ACTIVE query (a screen shows it) is re-read, coalesced {@link COALESCE_MS};
 *   - an INACTIVE one is removed, so it is never shown once behind.
 * A fetch that ends while `seen` moved past its basis is re-read again (a signal during a read is never lost).
 * An own save whose answer was written into a query raises that query's basis by its own versions only where nothing else came between (`ownWrite`):
 * the device's own signal then costs no read, another device's write still does.
 *
 * When it asks the server (`readState`) while a live screen is registered and the tab is visible: every {@link HEALTHY_HEARTBEAT_MS} while the channel is
 * healthy (the signals carry the changes; the beat is the safety net for a signal Realtime refused or dropped), every {@link HEARTBEAT_MS} otherwise.
 * Healthy means SUBSCRIBED, not deaf and not suspected of it, the last check answered, no screen left behind by a read that failed, no deaf channel found in the last {@link DISTRUST_MS}, and past its
 * probation: a channel that has just joined is checked every {@link HEARTBEAT_MS} until it delivers its first signal, or for {@link PROBATION_MS} (the first
 * join after Realtime stopped is answered before its stream runs: a change committed in that moment, after the join's own check, is never sent). Also at
 * once when the channel is (re)subscribed (when a live
 * screen or an active query with domains exists), when the tab becomes visible, on `online` and on resume. Never while the tab is hidden.
 *
 * The worst case: a channel that says SUBSCRIBED and has begun to deliver nothing shows a change up to one healthy beat late ({@link HEALTHY_HEARTBEAT_MS}
 * and the check's own time), once; from then on the beats are fast.
 *
 * What the badge says: "live" while the channel is SUBSCRIBED, not found deaf, and a signal or a check confirmed the versions within
 * {@link LIVE_FRESH_MS} ({@link UNSURE_FRESH_MS} when the last check failed); otherwise "reconnecting" with the seconds since the last confirmation.
 *
 * A deaf channel (V2-11 11-00, PO action 10-P5): Realtime can keep a channel SUBSCRIBED while it delivers nothing (the tenant restarted under it).
 * When a check finds a version the channel never told about while SUBSCRIBED, and no signal at all arrives within {@link DROP_GRACE_MS} after (a
 * broadcast racing the check would), the channel is deaf: the badge stops saying "live" and the core asks for one rejoin (`deps.rejoin`, a new join
 * with a fresh token). Bounded: the caller keeps at most one rejoin in flight, and a rejoin closer than the current gap after the last one is not asked
 * for ({@link REJOIN_MIN_GAP_MS}, doubling to {@link REJOIN_MAX_GAP_MS}; a signal on the channel resets it). A deaf channel is retried on each beat
 * once the gap allows. A new join, or any signal, clears deafness.
 */
export const HEARTBEAT_MS = 12_000;
export const HEALTHY_HEARTBEAT_MS = 60_000;
/** How long the beats stay fast after a channel was found deaf (it joined again, but has yet to prove itself). */
export const DISTRUST_MS = 300_000;
export const PROBATION_MS = 60_000;
export const COALESCE_MS = 400;
/** One healthy beat and the time its answer may take. */
export const LIVE_FRESH_MS = 75_000;
/** Two fast beats. */
export const UNSURE_FRESH_MS = 24_000;
export const DROP_GRACE_MS = 2_000;
export const REJOIN_MIN_GAP_MS = 30_000;
export const REJOIN_MAX_GAP_MS = 300_000;

export type LiveMetric = "live_reread" | "live_dropped" | "live_reconnect";

/** A query that depends on some domains (the data layer's `meta.domains`). `id` is stable for the query's life. */
export interface Dependent {
  id: string;
  domains: readonly LiveDomain[];
  /** A screen is showing it now. */
  active: boolean;
  /**
   * 09E-13 (R-13): a query held for the whole session (the session bootstrap) rather than shown by a screen. It converges like any other (a signal, a check,
   * a resume), but its presence alone never asks the server when the channel (re)joins: a page that is not a live screen still pays no call.
   */
  passive?: boolean;
}

export interface LiveCoreDeps {
  now: () => number;
  isVisible: () => boolean;
  /** Runs `fn` once after `ms`; returns the cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
  /** Runs `fn` every `ms`; returns the cancel function. */
  every: (fn: () => void, ms: number) => () => void;
  /** One `GET /api/live/state`; null when it failed or was refused (the badge then ages, nothing else happens). */
  readState: () => Promise<LiveSnapshot | null>;
  dependents: () => readonly Dependent[];
  reread: (id: string) => void;
  remove: (id: string) => void;
  /** The clinic's access level from a confirmed read, every time (`full` is the normal answer). */
  onAccess: (access: string) => void;
  /** The badge may have changed (call `badge()` again). */
  onChange: () => void;
  record: (metric: LiveMetric, value: number) => void;
  /** 10-P5: tear the channel down and join it again (token applied first). Optional: without it a deaf channel only loses the badge. */
  rejoin?: () => void;
}

export type LiveBadge = { live: true } | { live: false; secondsAgo: number | null };

export interface LiveCore {
  /**
   * A live screen (Today, Schedule) is open; returns the unregister function. The heartbeat runs while at least one is. `fromDocumentLoad`: the screen
   * belongs to the page this document loaded with (its data is the server render that preceded the channel's join), not to an in-app navigation (whose
   * data was read after the channel was listening): only such a screen takes a join check that was owed.
   */
  registerScreen(fromDocumentLoad?: boolean): () => void;
  /**
   * The Realtime channel's own state (SUBSCRIBED or not). `failed` (CLQ-40): the channel reported a refusal or a drop (CHANNEL_ERROR, TIMED_OUT,
   * CLOSED), as opposed to "not joined yet" or a close of our own.
   */
  channel(subscribed: boolean, failed?: boolean): void;
  /** CLQ-40: the channel reported a refusal or a drop since it was last SUBSCRIBED (the badge then says so without its first-connect grace). */
  channelFailed(): boolean;
  /** A signal arrived on the channel. */
  signal(domain: LiveDomain, version: number): void;
  /** A signal of a shape this build does not know: the safe answer is to ask. */
  unknownSignal(): void;
  /** The tab became visible or hidden (read `isVisible`). */
  visibilityChanged(): void;
  /** `online` or resume: ask now. */
  wake(): void;
  /** A fetch of a dependent started / ended (the data layer's cache events). */
  fetchStarted(id: string): void;
  /**
   * `ok` false: the read failed; the query keeps its old basis (its data is as old as before) and is tried again on the next confirmed check.
   * `carried`: the versions the answer itself carries from the statement that read it (a range, the bootstrap, the board): the basis is at least those.
   */
  fetchEnded(id: string, ok: boolean, carried?: Partial<Versions>): void;
  /** The query left the cache. */
  forget(id: string): void;
  /**
   * 09E PR 2 (PO option A): this device's own save answered. `versions` are the clinic versions the command's transaction produced (its answer's
   * `versions`), and the caller has written that answer into the queries `ids`. They are folded into `seen` (the signal of the same commit then moves
   * nothing), and each named query's basis rises for a domain only from exactly `version - 1` to `version`: the data held every write up to the one
   * before and now holds this one. A basis further behind means another device's write is not in the data: it is left, and the query is read as for
   * any newer version. A query whose read is in flight is left to that read (its answer replaces what was written).
   */
  ownWrite(versions: Partial<Versions>, ids: readonly string[]): void;
  /** The versions the page read before the data it handed over (hydration); only used while the query has no basis yet. */
  setBasis(id: string, versions: Versions): void;
  /** The basis of a query, for tests and the changed-elsewhere flag. */
  basisOf(id: string): Versions | undefined;
  seenVersions(): Versions;
  /** At least one signal or check has confirmed the versions since the core started. */
  hasConfirmed(): boolean;
  badge(): LiveBadge;
  stop(): void;
}

export function createLiveCore(deps: LiveCoreDeps): LiveCore {
  const seen = emptyVersions();
  /** The basis of what each query holds (committed when a fetch succeeds, or handed over by the page). */
  const basis = new Map<string, Versions>();
  /** `seen` at the start of each running fetch: it becomes the basis only if the fetch succeeds (a failed read leaves the old data). */
  const started = new Map<string, Versions>();
  const learnedAt = new Map<string, number>();
  let screens = 0;
  let subscribed = false;
  let channelFailed = false;
  let everSubscribed = false;
  /**
   * PR 2 review N1: the channel joined while no live screen (and no active, non-passive query) existed yet, so the join asked nothing. The first screen to
   * register, if it is the page the document loaded with, then makes that check: its data (the page's server read) is older than the moment the channel
   * started listening, and a change in between reached no one. A screen reached by in-app navigation read its data after the join: no check (a lane row
   * counts it). Once the join stopped being refused (the token is applied before it), the join usually lands before the screen's effect registers.
   */
  let joinCheckOwed = false;
  let lastConfirmed: number | null = null;
  let stopped = false;
  let beat: (() => void) | null = null;
  let beatMs = 0;
  let checkFailed = false;
  /** Queries whose last read failed: one that is on screen and behind is tried again on the next beat, so that beat must be a fast one. */
  const failedReads = new Set<string>();
  let distrustUntil = 0;
  let probationUntil = 0;
  let coalesce: (() => void) | null = null;
  let inFlight = false;
  /** 10-P5: the last signal's time, a pending drop suspicion (cancel), deafness, and the rejoin backoff. */
  let lastSignalAt: number | null = null;
  let suspect: (() => void) | null = null;
  let deaf = false;
  let lastRejoinAt: number | null = null;
  let rejoinGap = 0;

  const maybeRejoin = () => {
    // Never while the tab is hidden (no call then; the channel closes 60 s after hiding and the visible tab's join replaces it).
    if (stopped || !deaf || !subscribed || !deps.rejoin || !deps.isVisible()) return;
    const now = deps.now();
    if (lastRejoinAt !== null && now - lastRejoinAt < rejoinGap) return;
    lastRejoinAt = now;
    rejoinGap = rejoinGap === 0 ? REJOIN_MIN_GAP_MS : Math.min(rejoinGap * 2, REJOIN_MAX_GAP_MS);
    deps.rejoin();
  };

  const suspectDrop = () => {
    if (suspect) return;
    const at = deps.now();
    suspect = deps.schedule(() => {
      suspect = null;
      if (stopped || !subscribed) return;
      // Any signal after the check proves the channel delivers (the missed one raced the check, or was refused alone).
      if (lastSignalAt !== null && lastSignalAt >= at) return;
      deaf = true;
      distrustUntil = deps.now() + DISTRUST_MS;
      syncHeartbeat();
      deps.onChange();
      maybeRejoin();
    }, DROP_GRACE_MS);
  };

  const cancelSuspect = () => {
    suspect?.();
    suspect = null;
  };

  const staleDomains = (d: Dependent): boolean => {
    const b = basis.get(d.id);
    return d.domains.some((domain) => seen[domain] > (b?.[domain] ?? 0));
  };

  const confirmLive = () => {
    lastConfirmed = deps.now();
    deps.onChange();
  };

  const beatEvery = (): number => {
    const behind = failedReads.size > 0 && deps.dependents().some((d) => d.active && failedReads.has(d.id) && staleDomains(d));
    const healthy =
      subscribed && !deaf && suspect === null && !checkFailed && !behind && lastConfirmed !== null && deps.now() >= Math.max(distrustUntil, probationUntil);
    return healthy ? HEALTHY_HEARTBEAT_MS : HEARTBEAT_MS;
  };

  /** Starts, stops or re-times the beat. A beat whose period is unchanged keeps its phase. */
  const syncHeartbeat = () => {
    const wanted = !stopped && screens > 0 && deps.isVisible();
    const every = beatEvery();
    if (beat && (!wanted || every !== beatMs)) {
      beat();
      beat = null;
    }
    if (wanted && !beat) {
      beatMs = every;
      beat = deps.every(() => void check(), every);
    }
  };

  /** Re-reads the active stale dependents now; removes the inactive stale ones. */
  const flush = () => {
    coalesce = null;
    if (stopped) return;
    for (const d of deps.dependents()) {
      if (!staleDomains(d) || !d.active) continue;
      deps.reread(d.id);
    }
  };

  const evaluate = () => {
    if (stopped) return;
    let anyActive = false;
    for (const d of deps.dependents()) {
      if (!staleDomains(d)) continue;
      if (d.active) {
        anyActive = true;
        if (!learnedAt.has(d.id)) learnedAt.set(d.id, deps.now());
      } else if (started.has(d.id)) {
        // PR 2 review N1 follow-up: an inactive query whose read is in flight (a prefetched week) is left to its read: removing it would abort the read, and
        // its end evaluates it again with the versions the answer carries. (A join check now lands within a second of the page, inside the prefetch.)
        continue;
      } else {
        basis.delete(d.id);
        started.delete(d.id);
        learnedAt.delete(d.id);
        deps.remove(d.id);
      }
    }
    if (anyActive && !coalesce) coalesce = deps.schedule(flush, COALESCE_MS);
  };

  /** Folds versions into `seen`; returns whether any moved. */
  const learn = (versions: Partial<Versions>): boolean => {
    let moved = false;
    for (const domain of LIVE_DOMAINS) {
      const v = versions[domain];
      if (v !== undefined && v > seen[domain]) {
        seen[domain] = v;
        moved = true;
      }
    }
    return moved;
  };

  /** `join`: the check a (re)join makes (it closes the gap before the channel listened: a version it finds is no sign of a deaf channel). */
  async function check(join = false): Promise<void> {
    if (stopped) return;
    // One state call at a time: a trigger that arrives while one is out is answered by it (a signal carries its own version).
    if (inFlight) return;
    inFlight = true;
    // 10-P5: only a check made on a channel joined before it started, after versions were confirmed once, can find a signal the channel missed.
    const canFindDeaf = !join && subscribed && lastConfirmed !== null;
    joinCheckOwed = false;
    let snapshot: LiveSnapshot | null = null;
    try {
      snapshot = await deps.readState();
    } catch {
      snapshot = null;
    }
    inFlight = false;
    if (stopped) return;
    checkFailed = snapshot === null;
    if (snapshot) {
      // A version the channel should have told us about, found by the check while SUBSCRIBED: a dropped signal.
      const moved = learn(snapshot.versions);
      if (moved && subscribed) {
        deps.record("live_dropped", 1);
        if (canFindDeaf) suspectDrop();
      }
      confirmLive();
      deps.onAccess(snapshot.access);
      // Also when nothing moved: a query whose last re-read failed is still behind and is tried again on every confirmed beat.
      evaluate();
    }
    syncHeartbeat();
    // A channel already found deaf is asked to rejoin again on a later beat, once the backoff gap allows.
    if (deaf && !suspect) maybeRejoin();
  }

  return {
    registerScreen(fromDocumentLoad = false) {
      screens += 1;
      syncHeartbeat();
      if (subscribed && joinCheckOwed && fromDocumentLoad) void check(true);
      let done = false;
      return () => {
        if (done) return;
        done = true;
        screens -= 1;
        syncHeartbeat();
      };
    },
    channel(isSubscribed, failed = false) {
      if (stopped) return;
      if (isSubscribed) channelFailed = false;
      else if (failed) channelFailed = true;
      const was = subscribed;
      subscribed = isSubscribed;
      if (isSubscribed !== was) {
        cancelSuspect();
        // A new join is presumed to deliver (a deaf one is found again by the next check that sees a missed version).
        deaf = false;
        probationUntil = isSubscribed ? deps.now() + PROBATION_MS : 0;
        syncHeartbeat();
      }
      deps.onChange();
      if (isSubscribed && !was) {
        if (everSubscribed) deps.record("live_reconnect", 1);
        everSubscribed = true;
        // The check closes the gap between what a screen read and the moment the channel started listening. With no live screen and no query that
        // depends on a domain there is nothing to catch up (the first one to appear carries its own basis), so a page of another kind pays no call.
        if (screens > 0 || deps.dependents().some((d) => d.active && !d.passive)) void check(true);
        else joinCheckOwed = true;
      }
      if (!isSubscribed) joinCheckOwed = false;
    },
    signal(domain, version) {
      if (stopped) return;
      lastSignalAt = deps.now();
      if (deaf) deaf = false;
      rejoinGap = 0;
      probationUntil = 0;
      learn({ [domain]: version });
      confirmLive();
      syncHeartbeat();
      evaluate();
    },
    unknownSignal() {
      if (stopped) return;
      // Still a frame the channel delivered.
      lastSignalAt = deps.now();
      deaf = false;
      void check();
    },
    visibilityChanged() {
      if (stopped) return;
      syncHeartbeat();
      if (deps.isVisible()) void check();
    },
    wake() {
      if (!stopped && deps.isVisible()) void check();
    },
    fetchStarted(id) {
      started.set(id, { ...seen });
    },
    fetchEnded(id, ok, carried) {
      const from = started.get(id);
      started.delete(id);
      if (!ok) {
        failedReads.add(id);
        syncHeartbeat();
        return;
      }
      failedReads.delete(id);
      if (!from) return;
      const next = { ...from };
      for (const domain of LIVE_DOMAINS) {
        const v = carried?.[domain];
        if (typeof v === "number" && Number.isFinite(v) && v > next[domain]) next[domain] = v;
      }
      basis.set(id, next);
      const at = learnedAt.get(id);
      if (at !== undefined) {
        learnedAt.delete(id);
        deps.record("live_reread", Math.max(0, deps.now() - at));
      }
      syncHeartbeat();
      // The data this fetch returned is as old as its basis: when `seen` moved during the read, read again.
      evaluate();
    },
    forget(id) {
      failedReads.delete(id);
      basis.delete(id);
      started.delete(id);
      learnedAt.delete(id);
    },
    ownWrite(versions, ids) {
      if (stopped) return;
      const own: Partial<Versions> = {};
      for (const domain of LIVE_DOMAINS) {
        const v = versions[domain];
        if (typeof v === "number" && Number.isSafeInteger(v) && v > 0) own[domain] = v;
      }
      for (const id of ids) {
        const b = basis.get(id);
        if (!b || started.has(id)) continue;
        const next = { ...b };
        for (const domain of LIVE_DOMAINS) {
          const v = own[domain];
          if (v !== undefined && next[domain] === v - 1) next[domain] = v;
        }
        basis.set(id, next);
      }
      learn(own);
      // A query this write made current needs no re-read for it (a signal that came first already counted it): no re-read timing either.
      for (const d of deps.dependents()) {
        if (ids.includes(d.id) && !staleDomains(d)) learnedAt.delete(d.id);
      }
      evaluate();
    },
    setBasis(id, versions) {
      if (!basis.has(id)) basis.set(id, { ...versions });
    },
    basisOf: (id) => basis.get(id),
    seenVersions: () => ({ ...seen }),
    hasConfirmed: () => lastConfirmed !== null,
    channelFailed: () => channelFailed,
    badge() {
      const age = lastConfirmed === null ? null : deps.now() - lastConfirmed;
      if (subscribed && !deaf && age !== null && age <= (checkFailed ? UNSURE_FRESH_MS : LIVE_FRESH_MS)) return { live: true };
      return { live: false, secondsAgo: age === null ? null : Math.floor(age / 1000) };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      beat?.();
      beat = null;
      coalesce?.();
      coalesce = null;
      cancelSuspect();
    },
  };
}
