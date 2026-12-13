/**
 * V2-15 15-03 (D-6): `/api/ready` provider states and rate limit, against the local stack (real anon client, real
 * `public.rate_limit_hit`).
 *
 * - Body shape: the same top-level keys as before; `providers` holds exactly ai, billing, email and messaging, and
 *   `billing` is one of `live` | `test` | `off`.
 * - Billing key mode: the test lane's fake provider reads `off`; Razorpay with a (synthetic, runtime-assembled) test key
 *   reads `test`; a live key outside production is refused by the env schema and reads `off` (fail closed); the pure
 *   mapping gives `live` for a `rzp_live_` key. The body never carries the key id, the key secret or the webhook secret.
 * - Rate limit: 30 calls a minute per client address (`public.token_ip`, key space `ready:<address>`); the 31st from the
 *   same address is refused with 429, the fixed body and `Retry-After`, while another address still gets 200.
 * - A limiter fault is not a 429: the probe still runs and reports the database (503 when it does not answer either).
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RATE_LIMITED_BODY } from "@/lib/rate-limit/limit";
import { billingKeyMode } from "@/app/api/ready/billing-mode";

const state = vi.hoisted(() => ({ override: null as unknown }));

vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createPublicClient: () => (state.override as never) ?? actual.createPublicClient() };
});

const { GET } = await import("@/app/api/ready/route");

const READY_KEYS = ["checks", "correlationId", "jobs", "outbox", "providers", "status", "timestamp"];

/** A documentation-range IPv6 address unique to this run, so no other spec or run shares the bucket. */
function freshAddress(): string {
  const hex = randomBytes(6).toString("hex");
  return `2001:db8:${hex.slice(0, 4)}:${hex.slice(4, 8)}::${hex.slice(8, 12)}`;
}

function readyRequest(address: string): Request {
  return new Request("http://localhost/api/ready", { headers: { "x-forwarded-for": address } });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  state.override = null;
});

describe("/api/ready providers (15-03, D-6)", () => {
  it("keeps the top-level shape and reports exactly four providers, billing as a key mode", async () => {
    const res = await GET(readyRequest(freshAddress()));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(READY_KEYS);
    expect(Object.keys(body.providers).sort()).toEqual(["ai", "billing", "email", "messaging"]);
    expect(["live", "test", "off"]).toContain(body.providers.billing);
    // The test lane runs the fake billing provider.
    expect(body.providers.billing).toBe("off");
  });

  it("reads `test` for Razorpay with a test key and never puts the key id or a secret in the body", async () => {
    const keyId = ["rzp", "test", "SyntheticReady01"].join("_");
    const keySecret = ["synthetic", "ready", "key", "secret", "0000"].join("-");
    const webhookSecret = ["synthetic", "ready", "webhook", "0000"].join("-");
    vi.stubEnv("BILLING_PROVIDER", "razorpay");
    vi.stubEnv("RAZORPAY_KEY_ID", keyId);
    vi.stubEnv("RAZORPAY_KEY_SECRET", keySecret);
    vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", webhookSecret);
    const text = await (await GET(readyRequest(freshAddress()))).text();
    expect(JSON.parse(text).providers.billing).toBe("test");
    for (const secret of [keyId, keySecret, webhookSecret, "rzp_"]) expect(text).not.toContain(secret);
  });

  it("reads `off` when a live key is set outside production (the env schema refuses it: fail closed)", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const keyId = ["rzp", "live", "SyntheticReady01"].join("_");
    vi.stubEnv("BILLING_PROVIDER", "razorpay");
    vi.stubEnv("RAZORPAY_KEY_ID", keyId);
    vi.stubEnv("RAZORPAY_KEY_SECRET", "synthetic-ready-key-secret-0000");
    const text = await (await GET(readyRequest(freshAddress()))).text();
    expect(JSON.parse(text).providers.billing).toBe("off");
    expect(text).not.toContain(keyId);
  });

  it("maps the key id prefix: rzp_live_ -> live, rzp_test_ -> test, anything else or the fake provider -> off", () => {
    const live = ["rzp", "live", "Synthetic0001"].join("_");
    const test = ["rzp", "test", "Synthetic0001"].join("_");
    expect(billingKeyMode({ BILLING_PROVIDER: "razorpay", RAZORPAY_KEY_ID: live })).toBe("live");
    expect(billingKeyMode({ BILLING_PROVIDER: "razorpay", RAZORPAY_KEY_ID: test })).toBe("test");
    expect(billingKeyMode({ BILLING_PROVIDER: "razorpay", RAZORPAY_KEY_ID: "key_Synthetic0001" })).toBe("off");
    expect(billingKeyMode({ BILLING_PROVIDER: "razorpay" })).toBe("off");
    expect(billingKeyMode({ BILLING_PROVIDER: "fake", RAZORPAY_KEY_ID: live })).toBe("off");
  });
});

describe("/api/ready rate limit (15-03, public.token_ip in the ready: key space)", () => {
  it("answers 30 calls a minute from one address, refuses the 31st with 429, and still serves another address", async () => {
    const address = freshAddress();
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) statuses.push((await GET(readyRequest(address))).status);
    expect(statuses).toEqual(Array(30).fill(200));

    const limited = await GET(readyRequest(address));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual(RATE_LIMITED_BODY);
    const retryAfter = Number(limited.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(limited.headers.get("Cache-Control")).toBe("private, no-store");

    expect((await GET(readyRequest(freshAddress()))).status).toBe(200);
  });

  it("a limiter fault is not answered as 429: the probe runs and reports the database (503 here)", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const calls: string[] = [];
    state.override = {
      rpc: async (fn: string) => {
        calls.push(fn);
        return { data: null, error: { code: "08006", message: "synthetic connection failure" } };
      },
    };
    const res = await GET(readyRequest(freshAddress()));
    expect(calls).toEqual(["rate_limit_hit", "readiness_probe"]);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ status: "not_ready", checks: { database: "error", schema: "unknown" } });
    expect(JSON.stringify(body)).not.toContain("synthetic connection failure");
  });
});
