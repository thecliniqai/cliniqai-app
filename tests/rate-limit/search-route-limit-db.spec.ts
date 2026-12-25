/**
 * V2-12A 12A-02 tracer (D-14): `GET /api/patients/search` is limited per user. 120 searches in a minute answer 200; the
 * 121st answers 429 with `Retry-After` and the fixed body, `private, no-store`; another user of the same clinic still
 * searches. Local stack: `createClient()` is the seeded user's own JWT client, so the session, the membership and the
 * limiter run for real. Synthetic data only.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { awaitWindowRoom } from "../helpers/rate-limit";

const mockState = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => mockState.client };
});

import { GET } from "@/app/api/patients/search/route";

const search = () => GET(new NextRequest("http://localhost/api/patients/search?q=Synthetic"));

let owner: SeededTenant;
let receptionist: SeededTenant;

beforeAll(async () => {
  owner = await seedTenantWithOwner("Rate Limit Search Tracer");
  receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
});

describe("GET /api/patients/search rate limit (search.patients, 120 per user per minute)", () => {
  it("the 121st search in a minute is 429 with Retry-After and the fixed body; another user is unaffected", async () => {
    await awaitWindowRoom(60, 40);
    mockState.client = owner.client;
    for (let i = 1; i <= 120; i++) {
      const res = await search();
      expect(res.status, `search ${i}`).toBe(200);
    }
    const limited = await search();
    expect(limited.status).toBe(429);
    const retryAfter = Number(limited.headers.get("retry-after"));
    expect(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60).toBe(true);
    expect(limited.headers.get("cache-control")).toBe("private, no-store");
    expect(await limited.json()).toEqual({ error: "Too many requests. Wait a minute and try again.", code: "RATE_LIMITED" });
    // Going on is refused as well, never answered by a search that ran beside the limit.
    for (let i = 122; i <= 125; i++) {
      const again = await search();
      expect(again.status, `search ${i}`).toBe(429);
      expect(await again.json()).not.toHaveProperty("patients");
    }

    mockState.client = receptionist.client;
    expect((await search()).status).toBe(200);
  }, 120_000);
});
