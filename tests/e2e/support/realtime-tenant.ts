import type { Page } from "@playwright/test";
import type { getAdminClient } from "../../helpers/supabase-admin";

/**
 * The local Realtime's tenant connection and the clinic signals on a page's socket (the live specs).
 *
 * The CLI's Realtime (v2.140.10) stops its tenant connection 10 min after it started, and every 10 min after: its rebalance check compares the
 * node's region (`local`) with the seeded tenant's (`us-east-1`) and logs `Tenant realtime-dev has been terminated: {:shutdown, :rebalancing}`
 * (seen locally 600.0 s after "Starting replication for Broadcast Changes"; fixed upstream in supabase/realtime#2290, a later image). The
 * replication of `realtime.messages` stops with it. A channel joined before the stop stays SUBSCRIBED but hears nothing until any join starts the
 * tenant again, and a signal committed in between is never broadcast (the next replication starts at the current position).
 */

/** Joins a throwaway channel from the runner and leaves it: a join is what starts a stopped Realtime tenant (and its replication) again. */
export async function joinOnce(client: ReturnType<typeof getAdminClient>): Promise<void> {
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

export interface PageSignal {
  domain: string;
  version: number;
}

/**
 * The payload of a broadcast frame from the server, or undefined when the frame is not a broadcast. realtime-js 2 (vsn 2.0.0) sends a broadcast as a
 * BINARY frame: kind 4 (userBroadcast), the topic, event and metadata lengths, the payload encoding (1 = JSON), then topic, event, metadata and the
 * payload. A text frame is a JSON array `[join_ref, ref, topic, event, payload]`.
 */
function broadcastPayload(message: string | Buffer): { payload: unknown } | undefined {
  if (typeof message !== "string") {
    if (message.length < 5 || message[0] !== 4) return undefined;
    const offset = 5 + message[1] + message[2] + message[3];
    if (message[4] !== 1) return { payload: null };
    try {
      return { payload: JSON.parse(message.subarray(offset).toString("utf8")) as unknown };
    } catch {
      return { payload: null };
    }
  }
  try {
    const frame = JSON.parse(message) as unknown;
    if (Array.isArray(frame)) return frame[3] === "broadcast" ? { payload: (frame[4] as { payload?: unknown } | null)?.payload ?? null } : undefined;
    const object = frame as { event?: unknown; payload?: { payload?: unknown } };
    return object.event === "broadcast" ? { payload: object.payload?.payload ?? null } : undefined;
  } catch {
    return undefined;
  }
}

/** Passes every Realtime frame through, and records the broadcasts that reach the page and the clinic signals (`{domain, version}`) they carry. */
export async function recordBroadcasts(page: Page): Promise<{ count: () => number; signals: () => readonly PageSignal[] }> {
  let n = 0;
  const signals: PageSignal[] = [];
  await page.routeWebSocket(/\/realtime\//, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const broadcast = broadcastPayload(message);
      if (broadcast) {
        n += 1;
        const { domain, version } = (broadcast.payload ?? {}) as { domain?: unknown; version?: unknown };
        if (typeof domain === "string" && typeof version === "number") signals.push({ domain, version });
      }
      ws.send(message);
    });
  });
  return { count: () => n, signals: () => signals };
}
