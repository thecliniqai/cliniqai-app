/**
 * V2-12A 12A-02: rate-limit test helpers (local stack only; synthetic keys). The buckets are written as the local
 * superuser with the database's own key hash (`private.rate_limit_key_hash`), never with a copy of the formula.
 */
import { NextRequest } from "next/server";
import { RATE_LIMIT_POLICIES, type RateLimitPolicyName } from "@/lib/rate-limit/policies";
import { psql } from "./sql";

const SAFE_KEY = /^[0-9A-Za-z.:-]{1,64}$/;

/**
 * Fills `policy`'s bucket for `key` (a user id, a clinic id or an address) to its limit in the current window and in the
 * next one, so the next hit is refused even when the call lands just after a window boundary.
 */
export function fillBucket(policy: RateLimitPolicyName, key: string): void {
  if (!SAFE_KEY.test(key)) throw new Error("fillBucket: unexpected key shape");
  const { windowSeconds: w, limit } = RATE_LIMIT_POLICIES[policy];
  psql(`insert into private.rate_limit_buckets (bucket, key_hash, window_start, count)
        select '${policy}', private.rate_limit_key_hash('${policy}', '${key}'),
               to_timestamp((floor(extract(epoch from now()) / ${w}) + s) * ${w}), ${limit}
          from generate_series(0, 1) s
        on conflict (bucket, key_hash, window_start) do update set count = excluded.count`);
}

/** Removes every bucket of `key` under `policy` (all windows). */
export function clearBucket(policy: RateLimitPolicyName, key: string): void {
  if (!SAFE_KEY.test(key)) throw new Error("clearBucket: unexpected key shape");
  psql(`delete from private.rate_limit_buckets where bucket = '${policy}' and key_hash = private.rate_limit_key_hash('${policy}', '${key}')`);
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

/** Waits until at least `seconds` remain in the current window of `windowSeconds` (so a burst does not straddle two windows). */
export async function awaitWindowRoom(windowSeconds: number, seconds: number): Promise<void> {
  const left = windowSeconds - ((Date.now() / 1000) % windowSeconds);
  if (left < seconds) await new Promise((resolve) => setTimeout(resolve, Math.ceil(left * 1000) + 250));
}
