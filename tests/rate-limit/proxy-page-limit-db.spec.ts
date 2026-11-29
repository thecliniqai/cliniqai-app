/**
 * V2-12A 12A-02 (D-14): the public token pages are limited in `proxy.ts` per client address (`public.token_ip`, 30 a
 * minute, shared with their API routes). Over the limit the proxy answers the fixed 429 page itself (HTML, `Retry-After`,
 * `private, no-store`, the request id), before any session work; an encoded path is counted as the page it routes to;
 * other pages are not counted. Local stack (the limiter runs for real). Synthetic addresses only.
 */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { RATE_LIMITED_PAGE_HTML } from "@/lib/rate-limit/page";
import { awaitWindowRoom, fillBucket, uniqueSyntheticIp } from "../helpers/rate-limit";

const TOKEN = "synthetic-token-for-the-rate-limit-proxy-test-0001";

const get = (path: string, ip: string) => proxy(new NextRequest(`http://localhost${path}`, { headers: { "x-forwarded-for": ip } }));

describe("proxy: public token pages over the limit get the fixed 429 page", () => {
  it.each([`/r/${TOKEN}`, `/reschedule/${TOKEN}`, `/reports/view?token=${TOKEN}`, `/%72/${TOKEN}`])("%s", async (path) => {
    const ip = uniqueSyntheticIp();
    fillBucket("public.token_ip", ip);
    const res = await get(path, ip);
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const retryAfter = Number(res.headers.get("retry-after"));
    expect(retryAfter >= 1 && retryAfter <= 60).toBe(true);
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const body = await res.text();
    expect(body).toBe(RATE_LIMITED_PAGE_HTML);
    expect(body).not.toContain(TOKEN);
  });

  it("30 page loads from one address pass, the 31st is the 429 page; another address still passes", async () => {
    await awaitWindowRoom(60, 20);
    const ip = uniqueSyntheticIp();
    for (let i = 1; i <= 30; i++) {
      const res = await get(`/r/${TOKEN}`, ip);
      expect(res.status, `load ${i}`).toBe(200);
      expect(res.headers.get("x-middleware-next")).toBe("1");
    }
    expect((await get(`/reschedule/${TOKEN}`, ip)).status).toBe(429);
    expect((await get(`/r/${TOKEN}`, uniqueSyntheticIp())).status).toBe(200);
  }, 60_000);

  it("pages that are not token pages are not counted", async () => {
    const ip = uniqueSyntheticIp();
    fillBucket("public.token_ip", ip);
    expect((await get("/login", ip)).status).toBe(200);
    expect((await get("/rx", ip)).status).not.toBe(429);
  });
});
