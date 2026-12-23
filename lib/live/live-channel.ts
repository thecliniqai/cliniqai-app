import { parseSignal } from "./domains";
import type { LiveCore } from "./live-core";

/**
 * The clinic's one Realtime channel (`today:<tenant>`, private, broadcast event `today`), opened and closed by the live provider and rejoined when
 * the live core finds it deaf (V2-11 11-00, PO action 10-P5). Pure of React and of the Supabase bundle (the client is loaded by `load`), so
 * `tests/live/live-channel.spec.ts` runs it with a fake client.
 *
 * - Every join applies the user's token first (`realtime.setAuth()`, PR 2 review N1): a `subscribe` made before it joined with the publishable key.
 * - A join waits for the previous channel's removal: realtime-js hands back the existing channel of the same topic until it is removed.
 * - Only the current channel's frames and statuses reach the core (a removed channel's late `CLOSED` cannot mark the new one down).
 * - At most one rejoin in flight (the core's backoff spaces them).
 */
export interface LiveChannelLike {
  on(type: "broadcast", filter: { event: string }, callback: (message: { payload?: unknown }) => void): unknown;
  subscribe(callback: (status: string) => void): unknown;
}

export interface LiveRealtimeLike {
  realtime: { setAuth: () => Promise<unknown> };
  channel: (topic: string, options: { config: { private: boolean } }) => LiveChannelLike;
  removeChannel: (channel: LiveChannelLike) => Promise<unknown>;
}

export interface LiveChannel {
  open(): void;
  close(): void;
  /** Pushes the current token to the joined channel (tab visible again, back online). */
  refreshAuth(): void;
  /** Tears the channel down and joins again (no-op when closed or while a rejoin is in flight). */
  rejoin(): void;
}

export function createLiveChannel(opts: {
  load: () => Promise<LiveRealtimeLike>;
  topic: string;
  core: Pick<LiveCore, "channel" | "signal" | "unknownSignal">;
}): LiveChannel {
  const { load, topic, core } = opts;
  let client: LiveRealtimeLike | null = null;
  let current: LiveChannelLike | null = null;
  let wanted = false;
  let rejoining = false;
  /** Bumped by every open, close and rejoin: an async step of an older one stops. */
  let generation = 0;
  let leaving: Promise<unknown> = Promise.resolve();

  async function join(gen: number): Promise<void> {
    await leaving;
    if (gen !== generation) return;
    const c = client ?? (client = await load());
    if (gen !== generation) return;
    try {
      await c.realtime.setAuth();
    } catch {
      // No token (signed out mid-load): the join is refused and the core's checks keep the screen current.
    }
    if (gen !== generation) return;
    const channel = c.channel(topic, { config: { private: true } });
    current = channel;
    channel.on("broadcast", { event: "today" }, (message) => {
      if (channel !== current) return;
      const signal = parseSignal(message.payload);
      if (signal) core.signal(signal.domain, signal.version);
      else core.unknownSignal();
    });
    channel.subscribe((status) => {
      // CLQ-40: a refusal or a drop is reported as such, so the badge says Reconnecting without waiting out its first-connect grace.
      if (channel === current) core.channel(status === "SUBSCRIBED", status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED");
    });
  }

  /** Removes the current channel (a leave that times out still closes it in realtime-js, which drops it from the client's list). */
  function leave(): Promise<unknown> {
    const channel = current;
    current = null;
    if (!channel || !client) return Promise.resolve();
    const done = client.removeChannel(channel).catch(() => undefined);
    leaving = done;
    return done;
  }

  return {
    open() {
      if (wanted) return;
      wanted = true;
      const gen = ++generation;
      void join(gen).catch(() => undefined);
    },
    close() {
      if (!wanted) return;
      wanted = false;
      rejoining = false;
      generation += 1;
      void leave();
      core.channel(false);
    },
    refreshAuth() {
      void client?.realtime.setAuth().catch(() => undefined);
    },
    rejoin() {
      if (!wanted || rejoining || !current) return;
      rejoining = true;
      const gen = ++generation;
      core.channel(false);
      void (async () => {
        try {
          await leave();
          if (gen !== generation) return;
          await join(gen);
        } catch {
          // A failed load or join: the core's checks keep the screen current and its backoff asks again.
        } finally {
          if (gen === generation) rejoining = false;
        }
      })();
    },
  };
}
