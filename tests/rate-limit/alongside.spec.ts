/**
 * `readAlongsideLimit` (`lib/rate-limit/alongside.ts`): the limit is counted beside the read, not before it, and still decides who gets the answer.
 * Fake limiter client, no network. The real limit (request 121) is in search-route-limit-db.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readAlongsideLimit } from "@/lib/rate-limit/alongside";

type Hit = { data: unknown; error: { code?: string; message?: string } | null };
const allowed: Hit = { data: [{ allowed: true, remaining: 5, reset_at: new Date(Date.now() + 30_000).toISOString() }], error: null };
const refused = (seconds = 30): Hit => ({ data: [{ allowed: false, remaining: 0, reset_at: new Date(Date.now() + seconds * 1000).toISOString() }], error: null });

/** A limiter whose answer the test gives when it wants to. */
function limiter() {
  const answers: Array<(hit: Hit) => void> = [];
  const client = { rpc: () => new Promise<Hit>((resolve) => answers.push(resolve)) };
  return { client: client as never, answers };
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a read beside its rate limit", () => {
  it("starts the read before the limiter has answered, and hands it over only after it has", async () => {
    const l = limiter();
    const read = vi.fn(async () => "patients");
    let done: unknown = null;
    const pending = readAlongsideLimit(l.client, "search.patients", randomUUID(), read).then((r) => (done = r));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(l.answers).toHaveLength(1);
    expect(done, "the read is finished, the limiter is not: nothing is handed over").toBeNull();
    l.answers[0](allowed);
    await pending;
    expect(done).toEqual({ ok: true, value: "patients" });
  });

  it("a refusal gives the wait and none of the read's answer, aborts the read, and a read that fails after it bothers nobody", async () => {
    const l = limiter();
    let signal: AbortSignal | undefined;
    const pending = readAlongsideLimit(l.client, "search.patients", randomUUID(), (s) => {
      signal = s;
      return new Promise((_, reject) => s.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    await settle();
    l.answers[0](refused(30));
    const res = await pending;
    expect(res).toEqual({ ok: false, retryAfterSeconds: expect.any(Number) });
    expect(res).not.toHaveProperty("value");
    expect(signal?.aborted).toBe(true);
  });

  it("who goes on after a refusal is counted first until the window is over: no read per refused request; another user is not affected", async () => {
    vi.useFakeTimers();
    const l = limiter();
    const user = randomUUID();
    const read = vi.fn(async () => "patients");
    const ask = async (subject: string, hit: Hit) => {
      const pending = readAlongsideLimit(l.client, "search.patients", subject, read);
      await settle();
      const reads = read.mock.calls.length;
      l.answers.at(-1)!(hit);
      return { readsBeforeTheAnswer: reads, res: await pending };
    };
    expect((await ask(user, refused(30))).res.ok).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 50; i++) expect((await ask(user, refused(30))).res.ok).toBe(false);
    expect(read, "50 more refused requests, no read").toHaveBeenCalledTimes(1);

    expect((await ask(randomUUID(), allowed)).readsBeforeTheAnswer).toBe(2);
    // Still inside the window but let through: counted first, then read.
    const let1 = await ask(user, allowed);
    expect(let1).toEqual({ readsBeforeTheAnswer: 2, res: { ok: true, value: "patients" } });

    vi.advanceTimersByTime(31_000);
    expect((await ask(user, allowed)).readsBeforeTheAnswer, "the window is over: beside each other again").toBe(4);
  });

  it("a limiter that cannot answer does what the policy says: `open` hands the read over, `closed` refuses", async () => {
    const broken: Hit = { data: null, error: { code: "57014", message: "timeout" } };
    for (const [policy, ok] of [["search.patients", true], ["coupon.user", false]] as const) {
      const l = limiter();
      const pending = readAlongsideLimit(l.client, policy, randomUUID(), async () => "value");
      await settle();
      l.answers[0](broken);
      expect((await pending).ok, policy).toBe(ok);
    }
  });
});
