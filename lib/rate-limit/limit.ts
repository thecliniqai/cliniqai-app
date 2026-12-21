/**
 * V2-12A 12A-02 (D-14, P1-26, ADR-010): the shared limiter. One `public.rate_limit_hit` call per request (atomic upsert
 * in Postgres, migration 000160), so every app instance counts against the same bucket. The database derives `user` and
 * `tenant` keys from the session and hashes every key before storing it; this module only passes the policy name and,
 * for `ip` policies, the client address.
 *
 * `proxy.ts` uses it for the public token pages (with its own cookieless client). 12A-06a (M-2): an `ip` policy's key is
 * never the address: it is HMAC-SHA256(RATE_LIMIT_KEY_SECRET, address) as hex ({@link ipRateLimitKey}), the only shape
 * `public.rate_limit_hit` accepts for those policies.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { appError, type AppError } from "@/lib/errors/app-error";
import { errorTag, log, logWord } from "@/lib/log";
import { serverEnv } from "@/lib/env-server";
import { RATE_LIMIT_POLICIES, type AppRateLimitPolicyName } from "./policies";

/** The local lanes' key when RATE_LIMIT_KEY_SECRET is unset (the env schema requires a real one in staging/production). */
const LOCAL_FALLBACK_KEY = "not-real-rate-limit-key-".repeat(2);

function rateLimitKeySecret(): string {
  try {
    return serverEnv().RATE_LIMIT_KEY_SECRET ?? LOCAL_FALLBACK_KEY;
  } catch {
    return LOCAL_FALLBACK_KEY;
  }
}

/** 12A-06a (M-2): the opaque limiter key of a client address: HMAC-SHA256(RATE_LIMIT_KEY_SECRET, address), lower-case hex. */
export async function ipRateLimitKey(address: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(rateLimitKeySecret()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(address)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type RateLimitDecision =
  | { ok: true; remaining: number; resetAt: string }
  | { ok: false; error: AppError; retryAfterSeconds: number; unavailable?: true };

/** The fixed body of every 429 (route handlers); the same text the actions show. */
export const RATE_LIMITED_BODY = Object.freeze({ error: "Too many requests. Wait a minute and try again.", code: "RATE_LIMITED" });

export const RATE_LIMITED_HEADERS = { "Cache-Control": "private, no-store" } as const;

function limited(retryAfterSeconds: number): RateLimitDecision {
  return {
    ok: false,
    error: appError("RATE_LIMITED", { message: RATE_LIMITED_BODY.error, reason: "RATE_LIMITED" }),
    retryAfterSeconds,
  };
}

interface HitRow {
  allowed: boolean;
  remaining: number;
  reset_at: string;
}

function hitRow(data: unknown): HitRow | null {
  const row = Array.isArray(data) ? data[0] : data;
  if (typeof row !== "object" || row === null) return null;
  const r = row as Record<string, unknown>;
  if (typeof r.allowed !== "boolean" || typeof r.remaining !== "number" || typeof r.reset_at !== "string") return null;
  if (Number.isNaN(Date.parse(r.reset_at))) return null;
  return { allowed: r.allowed, remaining: r.remaining, reset_at: r.reset_at };
}

type RateLimitRpc = (
  fn: "rate_limit_hit",
  args: { p_policy: string; p_key?: string }
) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

/**
 * Counts one hit of the caller against `policy`. `key` is the client address for `ip` policies (sent as its
 * {@link ipRateLimitKey}) and must be absent for
 * `user` and `tenant` policies (the database derives those from `client`'s session). When the limiter itself cannot
 * answer, the policy's `onError` decides: `open` lets the request through and logs `ratelimit.unavailable`, `closed`
 * refuses it as limited (Retry-After = the policy's window, at most 60 s).
 */
export async function enforce(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: SupabaseClient<any, any, any> | null,
  policy: AppRateLimitPolicyName,
  key?: string
): Promise<RateLimitDecision> {
  const spec = RATE_LIMIT_POLICIES[policy];
  let failure = "no_client";
  try {
    if (client) {
      const rpc = client.rpc.bind(client) as unknown as RateLimitRpc;
      const sent = key !== undefined && spec.scope === "ip" ? await ipRateLimitKey(key) : key;
      const { data, error } = await rpc("rate_limit_hit", sent === undefined ? { p_policy: policy } : { p_policy: policy, p_key: sent });
      const row = error ? null : hitRow(data);
      if (row) {
        if (row.allowed) return { ok: true, remaining: row.remaining, resetAt: row.reset_at };
        const seconds = Math.ceil((Date.parse(row.reset_at) - Date.now()) / 1000);
        return limited(Math.min(Math.max(seconds, 1), spec.windowSeconds));
      }
      failure = error ? errorTag(error) : "result_shape";
    }
  } catch (err) {
    failure = errorTag(err);
  }
  log.warn({ event: "ratelimit.unavailable", module: logWord(policy), code: failure, reason: spec.onError === "open" ? "fail_open" : "fail_closed" });
  if (spec.onError === "open") return { ok: true, remaining: 0, resetAt: new Date(Date.now() + spec.windowSeconds * 1000).toISOString() };
  // Refused as limited, marked `unavailable` so a caller can tell a limiter fault from a real limit (it is not one).
  return { ...limited(Math.min(spec.windowSeconds, 60)), unavailable: true } as RateLimitDecision;
}

/** The 429 answer of a route handler: fixed body, `Retry-After`, `private, no-store`. */
export function rateLimitedResponse(retryAfterSeconds: number): Response {
  return Response.json(RATE_LIMITED_BODY, {
    status: 429,
    headers: { ...RATE_LIMITED_HEADERS, "Retry-After": String(retryAfterSeconds) },
  });
}

const IP_SHAPE = /^[0-9a-f:.]{1,64}$/;

/**
 * The client address for `ip` policies. Production runs on Vercel, which sets `x-forwarded-for` to the client's address
 * and overwrites any value the client sent (so it cannot be spoofed there); the first entry is the client. `x-real-ip`
 * (also platform-set) is the fallback. Anything that is not an IPv4/IPv6 shape becomes `unknown` (one shared bucket),
 * which still limits. An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) is the IPv4 address.
 */
export function clientIp(headers: Pick<Headers, "get">): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim().toLowerCase();
  const candidate = forwarded || headers.get("x-real-ip")?.trim().toLowerCase() || "";
  const ip = candidate.startsWith("::ffff:") && candidate.includes(".") ? candidate.slice(7) : candidate;
  return IP_SHAPE.test(ip) ? ip : "unknown";
}
