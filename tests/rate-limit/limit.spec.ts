/**
 * V2-12A 12A-02 (D-14): `lib/rate-limit/limit.ts` without a database. The client address is read from the platform
 * header and normalised; the limiter's answer becomes a decision (Retry-After from `reset_at`, bounded by the window);
 * when the limiter cannot answer, the policy decides (staff searches fail open with a warning, public and invite fail
 * closed); the 429 answer is the fixed body, `Retry-After`, `private, no-store`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { clientIp, enforce, ipRateLimitKey, RATE_LIMITED_BODY, rateLimitedResponse } from "@/lib/rate-limit/limit";
import { localIpRateLimitKey } from "../helpers/rate-limit";

function fakeClient(answer: { data: unknown; error: unknown } | Error) {
  const calls: unknown[] = [];
  const client = {
    rpc: (fn: string, args: unknown) => {
      calls.push([fn, args]);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("clientIp", () => {
  it.each([
    [{ "x-forwarded-for": "203.0.113.9" }, "203.0.113.9"],
    [{ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }, "203.0.113.9"],
    [{ "x-forwarded-for": " 2001:DB8::7 " }, "2001:db8::7"],
    [{ "x-forwarded-for": "::ffff:198.51.100.4" }, "198.51.100.4"],
    [{ "x-real-ip": "198.51.100.5" }, "198.51.100.5"],
    [{ "x-forwarded-for": "evil; drop table" }, "unknown"],
    [{}, "unknown"],
  ])("%j -> %s", (headers, expected) => {
    expect(clientIp(new Headers(headers as Record<string, string>))).toBe(expected);
  });
});

describe("enforce", () => {
  it("12A-06a M-2: an ip key is sent as HMAC-SHA256(RATE_LIMIT_KEY_SECRET, address) hex, never the address", async () => {
    const { client, calls } = fakeClient({ data: [{ allowed: true, remaining: 7, reset_at: new Date(Date.now() + 30_000).toISOString() }], error: null });
    await enforce(client, "public.token_ip", "203.0.113.9");
    const sent = (calls[0] as [string, { p_key: string }])[1].p_key;
    expect(sent).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(calls)).not.toContain("203.0.113.9");
    // The local lanes' key (unset here: the same local fallback the e2e server is pinned to), as the test helpers compute it.
    expect(sent).toBe(localIpRateLimitKey("203.0.113.9"));
    expect(await ipRateLimitKey("203.0.113.10")).not.toBe(sent);
  });

  it("passes the policy and only an ip key, and allows under the limit", async () => {
    const { client, calls } = fakeClient({ data: [{ allowed: true, remaining: 7, reset_at: new Date(Date.now() + 30_000).toISOString() }], error: null });
    expect(await enforce(client, "search.patients")).toMatchObject({ ok: true, remaining: 7 });
    expect(await enforce(client, "public.token_ip", "203.0.113.9")).toMatchObject({ ok: true });
    expect(calls).toEqual([
      ["rate_limit_hit", { p_policy: "search.patients" }],
      ["rate_limit_hit", { p_policy: "public.token_ip", p_key: localIpRateLimitKey("203.0.113.9") }],
    ]);
  });

  it("over the limit: RATE_LIMITED with Retry-After from reset_at, bounded to [1, window]", async () => {
    const soon = fakeClient({ data: [{ allowed: false, remaining: 0, reset_at: new Date(Date.now() + 12_400).toISOString() }], error: null });
    const decision = await enforce(soon.client, "search.patients");
    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.error).toMatchObject({ code: "RATE_LIMITED", reason: "RATE_LIMITED", message: RATE_LIMITED_BODY.error });
    expect(decision.retryAfterSeconds).toBe(13);
    // A real limit is never marked as a limiter fault.
    expect("unavailable" in decision).toBe(false);

    const past = fakeClient({ data: [{ allowed: false, remaining: 0, reset_at: new Date(Date.now() - 5_000).toISOString() }], error: null });
    expect(await enforce(past.client, "search.patients")).toMatchObject({ ok: false, retryAfterSeconds: 1 });
    const far = fakeClient({ data: [{ allowed: false, remaining: 0, reset_at: new Date(Date.now() + 900_000).toISOString() }], error: null });
    expect(await enforce(far.client, "search.patients")).toMatchObject({ ok: false, retryAfterSeconds: 60 });
  });

  it("limiter unavailable: staff search fails open with a warning, public and invite fail closed", async () => {
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const down = fakeClient({ data: null, error: { code: "PGRST301", message: "x" } });
    expect(await enforce(down.client, "search.patients")).toMatchObject({ ok: true });
    expect(await enforce(down.client, "public.token_ip", "203.0.113.9")).toMatchObject({ ok: false, retryAfterSeconds: 60, unavailable: true });
    expect(await enforce(fakeClient(new Error("network")).client, "invite.tenant")).toMatchObject({ ok: false, retryAfterSeconds: 60 });
    expect(await enforce(fakeClient({ data: [{ nope: 1 }], error: null }).client, "palette.user")).toMatchObject({ ok: true });
    expect(await enforce(null, "public.token_ip", "unknown")).toMatchObject({ ok: false });
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes('"event":"ratelimit.unavailable"'))).toHaveLength(5);
    expect(lines.join("")).not.toContain("203.0.113.9");
  });
});

describe("rateLimitedResponse", () => {
  it("is 429 with the fixed body, Retry-After and private, no-store", async () => {
    const res = rateLimitedResponse(17);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("17");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ error: "Too many requests. Wait a minute and try again.", code: "RATE_LIMITED" });
  });
});
