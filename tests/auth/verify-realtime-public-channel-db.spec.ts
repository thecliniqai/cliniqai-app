/**
 * V2-14 14-03 (lane B5), inherited item 08 triage S-10: "public Realtime" (the project's "Allow public access" switch).
 * What a local test can prove, over a real Realtime socket on the local stack. Synthetic data only.
 *
 * The local Realtime tenant runs with `private_only = false`: public channels are allowed, the same as a hosted project
 * whose "Allow public access" is still on (the worst case; PO action 14-P3 / 08-P4 turns it off on staging and
 * production, a dashboard setting no test here can read). Even so, the clinic's live signals do not leak: they are private
 * broadcasts (`realtime.send(..., true)`), delivered only to PRIVATE joins that pass the `realtime.messages` read policy.
 * A socket that joins `today:<A>` as a PUBLIC channel (no `private: true`) is let in, yet receives nothing while clinic A
 * changes: an anonymous socket, a member of clinic B, and even A's own member. A private join by A's member is the
 * control (it receives the same changes).
 */
import { randomUUID } from "node:crypto";
import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { publicEnv } from "@/lib/env";
import { seedTenantWithOwner, signInSeededUser, type SeededTenant } from "../helpers/tenants";
import { seedVisit } from "../helpers/billing-commands";
import { psql } from "../helpers/sql";

interface Listener {
  status: Promise<string>;
  signals: unknown[];
  channel: RealtimeChannel;
  client: SupabaseClient;
}

const SETTLE_MS = 3_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const live: Listener[] = [];

function listen(client: SupabaseClient, tenantId: string, isPrivate: boolean): Listener {
  const channel = client.channel(`today:${tenantId}`, { config: { private: isPrivate } });
  const signals: unknown[] = [];
  channel.on("broadcast", { event: "today" }, (message) => signals.push(message.payload));
  const status = new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve("NO_ANSWER"), SETTLE_MS);
    channel.subscribe((s) => {
      if (s === "SUBSCRIBED" || s === "CHANNEL_ERROR" || s === "TIMED_OUT" || s === "CLOSED") {
        clearTimeout(timer);
        resolve(s);
      }
    });
  });
  const listener = { status, signals, channel, client };
  live.push(listener);
  return listener;
}

async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
}

/** Waits until Realtime's project-wide event quota has headroom (see tests/realtime/today-signals.spec.ts). */
async function realtimeQuotaHeadroom(): Promise<void> {
  const [limit] = psql("select max_events_per_second from _realtime.tenants");
  const budget = (Number(limit) * 60) / 2;
  const end = Date.now() + 75_000;
  const recent = () => Number(psql("select count(*) from realtime.messages where inserted_at > now() - interval '65 seconds'")[0]);
  while (recent() > budget) {
    if (Date.now() > end) throw new Error("Realtime's event quota stayed spent");
    await sleep(1_000);
  }
}

describe("14-03 S-10: public channels on today:<clinic> receive nothing, even with public access allowed (local stack)", () => {
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;

  beforeAll(async () => {
    await realtimeQuotaHeadroom();
    tenantA = await seedTenantWithOwner(`Synthetic S10 Clinic A ${randomUUID().slice(0, 6)}`);
    tenantB = await seedTenantWithOwner(`Synthetic S10 Clinic B ${randomUUID().slice(0, 6)}`);
  }, 120_000);

  afterAll(async () => {
    for (const l of live) await l.client.removeChannel(l.channel);
  });

  it("precondition: the local Realtime tenant allows public channels (the hosted switch still on: the worst case)", () => {
    expect(psql("select private_only from _realtime.tenants")).toEqual(["f"]);
  });

  it("anonymous, clinic-B and clinic-A public joins are let in but get no signal; A's private join (control) does", async () => {
    const anon = createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const control = listen(tenantA.client, tenantA.tenantId, true);
    const publicAnon = listen(anon, tenantA.tenantId, false);
    const publicB = listen(tenantB.client, tenantA.tenantId, false);
    expect(await control.status).toBe("SUBSCRIBED");
    expect(await publicAnon.status, "a public join is allowed (public access on)").toBe("SUBSCRIBED");
    expect(await publicB.status).toBe("SUBSCRIBED");

    // The control must see clinic A's changes (the delivery path runs); retry while Realtime's replication warms up.
    let delivered = false;
    for (let attempt = 0; attempt < 8 && !delivered; attempt++) {
      const seen = control.signals.length;
      await seedVisit(tenantA);
      delivered = await until(() => control.signals.length > seen, 1_500);
    }
    expect(delivered, "the private control received clinic A's signals").toBe(true);

    // A's own member on a public channel of the same topic (a second device, its own socket): let in, but private
    // broadcasts never reach it.
    const publicA = listen(await signInSeededUser(tenantA.userEmail), tenantA.tenantId, false);
    expect(await publicA.status).toBe("SUBSCRIBED");
    const before = control.signals.length;
    await seedVisit(tenantA);
    await seedVisit(tenantA);
    expect(await until(() => control.signals.length >= before + 2, 3_000)).toBe(true);
    await sleep(1_000);

    expect(publicAnon.signals, "anonymous public join").toHaveLength(0);
    expect(publicB.signals, "clinic B public join").toHaveLength(0);
    expect(publicA.signals, "clinic A public join").toHaveLength(0);
  }, 90_000);
});
