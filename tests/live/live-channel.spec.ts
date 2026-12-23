/**
 * V2-11 11-00 (PO action 10-P5): a channel Realtime keeps SUBSCRIBED while it delivers nothing (the local tenant's "rebalancing", 10-NOTES "Flaky root
 * cause (CI 46192757178)") is found by the heartbeat and rejoined. The live core (`lib/live/live-core.ts`) and the channel (`lib/live/live-channel.ts`)
 * run together with a fake clock and a fake realtime client: no browser, no network.
 */
import { describe, expect, it } from "vitest";
import type { LiveSnapshot, Versions } from "@/lib/live/domains";
import { createLiveChannel, type LiveChannelLike, type LiveRealtimeLike } from "@/lib/live/live-channel";
import {
  COALESCE_MS,
  createLiveCore,
  DROP_GRACE_MS,
  HEARTBEAT_MS,
  REJOIN_MIN_GAP_MS,
  type Dependent,
  type LiveMetric,
} from "@/lib/live/live-core";

const V = (v: Partial<Versions> = {}): Versions => ({ schedule: 0, queue: 0, billing: 0, settings: 0, ...v });

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

class FakeChannel implements LiveChannelLike {
  broadcast: ((message: { payload?: unknown }) => void) | null = null;
  status: ((status: string) => void) | null = null;
  subscribedWithToken: string | null = null;
  removed = false;
  constructor(
    readonly topic: string,
    private readonly client: FakeClient,
  ) {}
  on(_type: "broadcast", _filter: { event: string }, callback: (message: { payload?: unknown }) => void) {
    this.broadcast = callback;
    return this;
  }
  subscribe(callback: (status: string) => void) {
    this.status = callback;
    this.subscribedWithToken = this.client.token;
    this.client.log.push(`subscribe:${this.client.channels.indexOf(this)}`);
    return this;
  }
  /** The server: a frame on this channel (a removed channel delivers nothing). */
  send(domain: string, version: number) {
    if (!this.removed) this.broadcast?.({ payload: { domain, version } });
  }
}

class FakeClient implements LiveRealtimeLike {
  channels: FakeChannel[] = [];
  log: string[] = [];
  token: string | null = null;
  tokenSeq = 0;
  realtime = {
    setAuth: async () => {
      this.tokenSeq += 1;
      this.token = `token-${this.tokenSeq}`;
      this.log.push("setAuth");
    },
  };
  channel(topic: string) {
    const live = this.channels.find((c) => c.topic === topic && !c.removed);
    if (live) return live;
    const c = new FakeChannel(topic, this);
    this.channels.push(c);
    return c;
  }
  async removeChannel(channel: LiveChannelLike) {
    const c = channel as FakeChannel;
    this.log.push(`remove:${this.channels.indexOf(c)}`);
    c.removed = true;
    c.status?.("CLOSED");
    return "ok";
  }
}

function harness() {
  let now = 1_000_000;
  const timers = new Map<number, { at: number; every?: number; fn: () => void }>();
  let nextTimer = 1;
  let answer: LiveSnapshot = { versions: V(), access: "full" };
  const rereads: string[] = [];
  const metrics: Array<[LiveMetric, number]> = [];
  const dependents: Dependent[] = [{ id: "schedule", domains: ["schedule"], active: true }];
  let rejoin: (() => void) | null = null;
  let rejoinAsks = 0;

  const core = createLiveCore({
    now: () => now,
    isVisible: () => true,
    schedule: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, fn });
      return () => timers.delete(id);
    },
    every: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: now + ms, every: ms, fn });
      return () => timers.delete(id);
    },
    readState: () => Promise.resolve(answer),
    dependents: () => dependents,
    reread: (id) => rereads.push(id),
    remove: () => undefined,
    onAccess: () => undefined,
    onChange: () => undefined,
    record: (m, v) => metrics.push([m, v]),
    rejoin: () => {
      rejoinAsks += 1;
      rejoin?.();
    },
  });
  const client = new FakeClient();
  const channel = createLiveChannel({ load: async () => client, topic: "today:t1", core });
  rejoin = () => channel.rejoin();

  return {
    core,
    client,
    channel,
    rereads,
    metrics,
    rejoinAsks: () => rejoinAsks,
    /** The database moved (another device wrote): the next state read sees it. */
    commit: (versions: Partial<Versions>) => (answer = { versions: V(versions), access: "full" }),
    current: () => client.channels.filter((c) => !c.removed).at(-1)!,
    advance: async (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, t] = due;
        now = t.at;
        if (t.every) t.at += t.every;
        else timers.delete(id);
        t.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

/** Opens the channel, joins it, registers the schedule screen and reads it once (basis 0). */
async function joined() {
  const h = harness();
  h.core.registerScreen();
  h.channel.open();
  await flush();
  h.current().status!("SUBSCRIBED");
  await flush();
  h.core.fetchStarted("schedule");
  h.core.fetchEnded("schedule", true);
  return h;
}

describe("live channel: a SUBSCRIBED channel that delivers nothing (10-P5)", () => {
  it("joins with the user's token applied first", async () => {
    const h = await joined();
    expect(h.client.log).toEqual(["setAuth", "subscribe:0"]);
    expect(h.client.channels[0].subscribedWithToken).toBe("token-1");
    expect(h.core.badge()).toEqual({ live: true });
  });

  it("the heartbeat finds a missed version, the channel is removed and a new one joins after setAuth, and its signals apply", async () => {
    const h = await joined();
    const deaf = h.current();

    // Another device writes; the deaf channel delivers nothing. The heartbeat finds schedule 1 and the screen re-reads (as before 10-P5).
    h.commit({ schedule: 1 });
    // (No `deaf.send`: the server's broadcast never reaches this channel.)
    await h.advance(HEARTBEAT_MS);
    expect(h.metrics.filter(([m]) => m === "live_dropped")).toEqual([["live_dropped", 1]]);
    await h.advance(COALESCE_MS);
    expect(h.rereads).toEqual(["schedule"]);

    // No frame within the grace: the channel is deaf, the badge stops saying live and one rejoin runs.
    await h.advance(DROP_GRACE_MS);
    expect(h.rejoinAsks()).toBe(1);
    expect(h.client.log).toEqual(["setAuth", "subscribe:0", "remove:0", "setAuth", "subscribe:1"]);
    const fresh = h.current();
    expect(fresh).not.toBe(deaf);
    expect(fresh.subscribedWithToken).toBe("token-2");
    expect(h.core.badge().live).toBe(false);

    // The old channel's late CLOSED does not mark the new one down; the new join is live again.
    deaf.status!("CLOSED");
    fresh.status!("SUBSCRIBED");
    await flush();
    expect(h.core.badge()).toEqual({ live: true });
    expect(h.metrics.filter(([m]) => m === "live_reconnect")).toEqual([["live_reconnect", 1]]);

    // The screen's read after the rejoin holds schedule 1; the next write arrives by the new channel's signal, well before any heartbeat.
    h.core.fetchStarted("schedule");
    h.core.fetchEnded("schedule", true, { schedule: 1 });
    h.rereads.length = 0;
    h.commit({ schedule: 2 });
    fresh.send("schedule", 2);
    await h.advance(COALESCE_MS);
    expect(h.core.seenVersions().schedule).toBe(2);
    expect(h.rereads).toEqual(["schedule"]);
    // A frame on the removed channel reaches nothing.
    deaf.broadcast!({ payload: { domain: "schedule", version: 9 } });
    expect(h.core.seenVersions().schedule).toBe(2);
  });

  it("a broadcast that raced the check (a frame within the grace) is no drop: no rejoin", async () => {
    const h = await joined();
    h.commit({ schedule: 1 });
    await h.advance(HEARTBEAT_MS);
    expect(h.metrics.filter(([m]) => m === "live_dropped")).toHaveLength(1);
    h.current().send("schedule", 1);
    await h.advance(DROP_GRACE_MS * 2);
    expect(h.rejoinAsks()).toBe(0);
    expect(h.client.log).toEqual(["setAuth", "subscribe:0"]);
    expect(h.core.badge()).toEqual({ live: true });
  });

  it("the join's own check finding versions (the gap before the channel listened, the first confirmation) is no deaf channel: no rejoin", async () => {
    const h = harness();
    h.commit({ schedule: 5, queue: 3 });
    h.core.registerScreen();
    h.channel.open();
    await flush();
    h.current().status!("SUBSCRIBED");
    await flush();
    expect(h.core.seenVersions()).toEqual(V({ schedule: 5, queue: 3 }));
    await h.advance(DROP_GRACE_MS * 2);
    expect(h.rejoinAsks()).toBe(0);
    expect(h.core.badge()).toEqual({ live: true });
  });

  it("is bounded: one rejoin in flight, and a channel deaf again soon after is rejoined only after the backoff gap", async () => {
    const h = await joined();
    // A rejoin asked twice while the first is in flight runs once.
    h.channel.rejoin();
    h.channel.rejoin();
    await flush();
    expect(h.client.log.filter((l) => l.startsWith("remove"))).toHaveLength(1);
    h.current().status!("SUBSCRIBED");
    await flush();

    // Deaf: rejoined at once.
    h.commit({ schedule: 1 });
    await h.advance(HEARTBEAT_MS + DROP_GRACE_MS);
    expect(h.rejoinAsks()).toBe(1);
    h.current().status!("SUBSCRIBED");
    await flush();

    // Deaf again right after: not rejoined before the gap; the badge is not live meanwhile; retried by a beat once the gap passed.
    h.commit({ schedule: 2 });
    await h.advance(HEARTBEAT_MS + DROP_GRACE_MS);
    expect(h.rejoinAsks()).toBe(1);
    expect(h.core.badge().live).toBe(false);
    await h.advance(REJOIN_MIN_GAP_MS);
    expect(h.rejoinAsks()).toBe(2);
    const removes = h.client.log.filter((l) => l.startsWith("remove")).length;
    expect(removes).toBe(3);
  });
});

describe("live channel: a refused or dropped channel is reported as such (CLQ-40)", () => {
  it.each(["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"])("%s marks the channel failed until it is SUBSCRIBED again; not joined yet is not a failure", async (status) => {
    const h = harness();
    h.channel.open();
    await flush();
    // Joining, nothing reported yet: a slow first connect, not a failure (the badge keeps its first-connect grace).
    expect(h.core.channelFailed()).toBe(false);
    h.current().status!(status);
    await flush();
    expect(h.core.channelFailed()).toBe(true);
    expect(h.core.badge().live).toBe(false);
    h.current().status!("SUBSCRIBED");
    await flush();
    expect(h.core.channelFailed()).toBe(false);
  });

  it("our own close is not a failure", async () => {
    const h = await joined();
    h.channel.close();
    await flush();
    expect(h.core.channelFailed()).toBe(false);
  });
});
