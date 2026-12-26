/**
 * Which visits the archive repair asks for, and what it loads (`features/consultation/missing-archives.ts`), with a fake database. What it archives, and that
 * the signer alone can, is tests/billing/finish-visit-after-response-db.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServiceContext } from "@/lib/auth/context";

const service = vi.hoisted(() => ({ loads: 0, tried: [] as string[], outcome: new Map<string, string>(), gate: null as Promise<void> | null }));
vi.mock("@/features/consultation/service", () => {
  service.loads += 1;
  return {
    archiveSealedPrescriptionPdf: async (_ctx: unknown, id: string) => {
      service.tried.push(id);
      await service.gate;
      return service.outcome.get(id) ?? "archived";
    },
  };
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MIN = 60_000;

/** A database holding the visits with no PDF (newest first is the highest number); it applies the exclusion and the limit the query asks for. */
function world(missing: number[]) {
  const state = { missing: new Set(missing.map(id)), queries: 0, skipped: [] as number[], broken: false };
  const db = {
    from: () => {
      state.queries += 1;
      let excluded: string[] = [];
      const q = {
        select: () => q, eq: () => q, gte: () => q, lte: () => q, is: () => q,
        not: (column: string, op: string, value: unknown) => {
          if (column === "id" && op === "in") excluded = String(value).replace(/[()]/g, "").split(",");
          return q;
        },
        order: (_column: string, o: { ascending: boolean }) => {
          expect(o.ascending, "newest first").toBe(false);
          return q;
        },
        limit: async (n: number) => {
          state.skipped.push(excluded.length);
          if (state.broken) throw new Error("synthetic network failure");
          return { data: [...state.missing].filter((v) => !excluded.includes(v)).sort().reverse().slice(0, n).map((v) => ({ id: v, signed_at: `2026-12-25T00:00:00.${v.slice(-3)}Z` })), error: null };
        },
      };
      return q;
    },
  };
  return { state, ctx: (userId = "u1") => ({ userId, tenantId: "t1", roles: ["doctor"], actorType: "user", db }) as unknown as ServiceContext };
}

let repair: typeof import("@/features/consultation/missing-archives").archiveMissingPrescriptionPdfs;
beforeEach(async () => {
  vi.resetModules();
  service.loads = 0;
  service.tried = [];
  service.gate = null;
  service.outcome.clear();
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation(() => true);
  repair = (await import("@/features/consultation/missing-archives")).archiveMissingPrescriptionPdfs;
});
afterEach(() => vi.restoreAllMocks());

describe("the archive repair", () => {
  it("with nothing missing it is one query and never loads the PDF renderer; with something missing it does", async () => {
    const w = world([]);
    for (let i = 0; i < 5; i++) expect(await repair(w.ctx(), i * 5 * MIN)).toEqual({ archived: 0, failed: 0 });
    expect(w.state.queries).toBe(5);
    expect(service.loads).toBe(0);
    w.state.missing.add(id(1));
    expect(await repair(w.ctx(), 30 * MIN)).toEqual({ archived: 1, failed: 0 });
    expect(service.loads).toBe(1);
  });

  it("25 visits that can never be archived do not keep a newer or an older one from its turn", async () => {
    const stuck = Array.from({ length: 25 }, (_, i) => i + 10);
    const w = world([1, ...stuck]);
    for (const n of stuck) service.outcome.set(id(n), n % 2 ? "failed" : "not_needed");
    // A visit signed later is taken by the very next check.
    await repair(w.ctx(), 0);
    w.state.missing.add(id(99));
    await repair(w.ctx(), 5 * MIN);
    expect(service.tried).toContain(id(99));
    w.state.missing.delete(id(99));
    // The oldest one, behind all 25, is reached within a clinic morning of 5-minute checks.
    let at = 10 * MIN;
    while (!service.tried.includes(id(1)) && at <= 4 * 60 * MIN) {
      await repair(w.ctx(), at);
      at += 5 * MIN;
    }
    expect(service.tried).toContain(id(1));
  });

  it("a failure waits half an hour, then an hour, and is another user's business not at all", async () => {
    const w = world([1]);
    service.outcome.set(id(1), "failed");
    const tries = async (user: string, minute: number) => {
      service.tried = [];
      const res = await repair(w.ctx(user), minute * MIN);
      return [service.tried.length, res.failed];
    };
    expect(await tries("u1", 0)).toEqual([1, 1]);
    expect(await tries("u1", 29)).toEqual([0, 0]);
    expect(await tries("u1", 30)).toEqual([1, 1]);
    expect(await tries("u1", 89)).toEqual([0, 0]);
    expect(await tries("u1", 90)).toEqual([1, 1]);
    expect(await tries("u2", 91)).toEqual([1, 1]);
  });

  it("checks that overlap make one repair; another member's goes on; the next check works again, also after a failure that threw", async () => {
    const w = world([1]);
    let open = () => {};
    service.gate = new Promise((resolve) => (open = resolve));
    const first = repair(w.ctx(), 0);
    await vi.waitFor(() => expect(service.tried).toEqual([id(1)]));
    expect(await Promise.all([repair(w.ctx(), 0), repair(w.ctx(), 1)])).toEqual([{ archived: 0, failed: 0 }, { archived: 0, failed: 0 }]);
    expect(service.tried).toEqual([id(1)]);
    const other = repair(w.ctx("u2"), 0);
    await vi.waitFor(() => expect(service.tried).toEqual([id(1), id(1)]));
    open();
    expect(await first).toEqual({ archived: 1, failed: 0 });
    await other;

    w.state.broken = true;
    await expect(repair(w.ctx(), MIN)).rejects.toThrow("synthetic");
    w.state.broken = false;
    expect(await repair(w.ctx(), 2 * MIN)).toEqual({ archived: 1, failed: 0 });
  });

  it("names at most 100 visits in one query, and a waiting visit beyond them is still not tried again", async () => {
    const w = world(Array.from({ length: 150 }, (_, i) => i + 1));
    for (let n = 1; n <= 150; n++) service.outcome.set(id(n), "failed");
    // All inside the first half hour, so every visit that failed is still waiting.
    for (let i = 0; i < 60; i++) await repair(w.ctx(), i * 1_000);
    expect(Math.max(...w.state.skipped)).toBe(100);
    expect(service.tried.length).toBeGreaterThanOrEqual(100);
    expect(new Set(service.tried).size, "nobody twice").toBe(service.tried.length);
  });
});
