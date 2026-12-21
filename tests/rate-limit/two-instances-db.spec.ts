/**
 * V2-12A 12A-02 (D-14; threat register "limiter bypass with parallel instances", High): two app instances share one
 * limit. Two independent Supabase clients (two sessions of the same synthetic user, as two server instances would
 * hold) fire 70 parallel hits each at `search.patients` (120 a minute): exactly 120 are allowed, whatever the
 * interleaving, because each hit is one atomic upsert in Postgres.
 *
 * Fails without the atomic upsert (read the count, then write count + 1): more than 120 are allowed (12A-NOTES).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { seedTenantWithOwner, signInSeededUser, type SeededTenant } from "../helpers/tenants";
import { awaitWindowRoom } from "../helpers/rate-limit";
import type { TestDb } from "../helpers/db";

let owner: SeededTenant;
let instanceA: TestDb;
let instanceB: TestDb;

beforeAll(async () => {
  owner = await seedTenantWithOwner("Rate Limit Two Instances");
  instanceA = await signInSeededUser(owner.userEmail);
  instanceB = await signInSeededUser(owner.userEmail);
});

type Hit = { allowed: boolean; reset_at: string };

async function burst(client: TestDb, n: number): Promise<Hit[]> {
  const rpc = client.rpc.bind(client) as unknown as (fn: string, args: object) => Promise<{ data: Hit[] | null; error: unknown }>;
  const answers = await Promise.all(Array.from({ length: n }, () => rpc("rate_limit_hit", { p_policy: "search.patients" })));
  return answers.map(({ data, error }) => {
    if (error || !data?.[0]) throw new Error("rate_limit_hit failed");
    return data[0];
  });
}

describe("rate limiter across two instances", () => {
  it("2 x 70 parallel hits at a limit of 120: exactly 120 allowed", async () => {
    // The burst stays inside one 60 s window (it takes well under a second).
    await awaitWindowRoom(60, 15);
    const [a, b] = await Promise.all([burst(instanceA, 70), burst(instanceB, 70)]);
    const hits = [...a, ...b];
    expect(new Set(hits.map((h) => h.reset_at)).size).toBe(1);
    expect(hits.filter((h) => h.allowed)).toHaveLength(120);
    expect(hits.filter((h) => !h.allowed)).toHaveLength(20);
  }, 60_000);
});
