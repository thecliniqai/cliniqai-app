/**
 * V2-12A 12A-02: rate-limit test helpers (local stack only; synthetic keys). The buckets are written as the local
 * superuser with the database's own key hash (`private.rate_limit_key_hash`), never with a copy of the formula.
 */
import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { RATE_LIMIT_POLICIES, type RateLimitPolicyName } from "@/lib/rate-limit/policies";
import { LOCAL_RATE_LIMIT_KEY_SECRET } from "../setup/test-env";
import { psql } from "./sql";

/**
 * 12A-06a (M-2): the stored key of an `ip` policy is the app's HMAC of the address under the local lanes' synthetic
 * RATE_LIMIT_KEY_SECRET (Vitest leaves it unset, so the app uses the same local key; the e2e server is pinned to it).
 * tests/rate-limit/limit.spec.ts asserts this equals `ipRateLimitKey`.
 */
export function localIpRateLimitKey(address: string): string {
  return createHmac("sha256", LOCAL_RATE_LIMIT_KEY_SECRET).update(address).digest("hex");
}

function storedKey(policy: RateLimitPolicyName, key: string): string {
  return RATE_LIMIT_POLICIES[policy].scope === "ip" ? localIpRateLimitKey(key) : key;
}

const SAFE_KEY = /^[0-9A-Za-z.:-]{1,64}$/;

/**
 * Fills `policy`'s bucket for `key` (a user id, a clinic id or an address) to its limit in the current window and in the
 * next one, so the next hit is refused even when the call lands just after a window boundary.
 */
export function fillBucket(policy: RateLimitPolicyName, key: string): void {
  if (!SAFE_KEY.test(key)) throw new Error("fillBucket: unexpected key shape");
  const { windowSeconds: w, limit } = RATE_LIMIT_POLICIES[policy];
  psql(`insert into private.rate_limit_buckets (bucket, key_hash, window_start, count)
        select '${policy}', private.rate_limit_key_hash('${policy}', '${storedKey(policy, key)}'),
               to_timestamp((floor(extract(epoch from now()) / ${w}) + s) * ${w}), ${limit}
          from generate_series(0, 1) s
        on conflict (bucket, key_hash, window_start) do update set count = excluded.count`);
}

/** Removes every bucket of `key` under `policy` (all windows). */
export function clearBucket(policy: RateLimitPolicyName, key: string): void {
  if (!SAFE_KEY.test(key)) throw new Error("clearBucket: unexpected key shape");
  psql(`delete from private.rate_limit_buckets where bucket = '${policy}' and key_hash = private.rate_limit_key_hash('${policy}', '${storedKey(policy, key)}')`);
}

/** A synthetic IPv6 documentation address (RFC 3849), unique per call: no two test files share a public bucket. */
export function uniqueSyntheticIp(): string {
  const r = () => Math.floor(Math.random() * 0xffff).toString(16);
  return `2001:db8:${r()}:${r()}:${r()}:${r()}:${r()}:${r()}`;
}

/**
 * A request to a public token route from its own synthetic client address (`x-forwarded-for`, as the platform sets it),
 * so tests that call those routes many times never share the `public.token_ip` bucket (30 a minute per address).
 */
export function publicTokenRequest(url: string, init: ConstructorParameters<typeof NextRequest>[1] = {}): NextRequest {
  const headers = new Headers(init.headers);
  if (!headers.has("x-forwarded-for")) headers.set("x-forwarded-for", uniqueSyntheticIp());
  return new NextRequest(url, { ...init, headers });
}

/** How long {@link awaitWindowRoom} would wait now (0 when at least `seconds` remain in the window). */
export function windowRoomWaitMs(windowSeconds: number, seconds: number): number {
  const left = windowSeconds - ((Date.now() / 1000) % windowSeconds);
  return left < seconds ? Math.ceil(left * 1000) + 250 : 0;
}

/** Waits until at least `seconds` remain in the current window of `windowSeconds` (so a burst does not straddle two windows). */
export async function awaitWindowRoom(windowSeconds: number, seconds: number): Promise<void> {
  const wait = windowRoomWaitMs(windowSeconds, seconds);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
