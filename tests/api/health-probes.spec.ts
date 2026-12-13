/**
 * Health and readiness probes (D-18; V2-03 03-01, P1-15, C50 g). DB lane: the readiness route runs against the local
 * stack through an anon client (what the cookie client is for a signed-out caller).
 *
 * - `/api/health`: liveness only, plus `region` and `release` from the platform names (null locally, shape-checked).
 * - `/api/ready`: one `readiness_probe(p_expected_migration)` RPC through the cookie-less public client; the body holds
 *   only the allow-listed keys, all booleans (no count, no migration version: 03-13c M-PROBE); ready only when the
 *   build's EXPECTED_MIGRATION is applied; no service role (it still answers 200 when `@/lib/supabase/system` throws on
 *   import); providers reported from the env schema; a failure is a 503 carrying no error text, logged with an error
 *   code only.
 * - The proxy passes both probes through without a session refresh.
 */
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { publicEnv } from "@/lib/env";

const state = vi.hoisted(() => ({ client: null as unknown, cookieClientCalls: 0 }));

// The service-role factory must not be reachable from the readiness route at all.
vi.mock("@/lib/supabase/system", () => {
  throw new Error("readiness must not import the service-role client");
});

vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return {
    ...actual,
    createPublicClient: () => state.client,
    createClient: async () => {
      state.cookieClientCalls += 1;
      return state.client;
    },
  };
});

const { GET: getHealth } = await import("@/app/api/health/route");
const { GET: getReady } = await import("@/app/api/ready/route");
const { proxy } = await import("@/proxy");

function anonClient() {
  return createSupabaseClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

const READY_KEYS = ["checks", "correlationId", "jobs", "outbox", "providers", "status", "timestamp"];
const OUTBOX_KEYS = ["messagesBacklog", "messagesFailed24h", "webhooksBacklog", "webhooksFailed24h"];
/** 04-04 (R-41): the job-queue flags, booleans only. */
const JOBS_KEYS = ["alertsCriticalOpen", "backlog", "dead24h", "runnerStale"];
const { EXPECTED_MIGRATION } = await import("@/app/api/ready/expected-migration");

/** A probe client answering `data` and recording the arguments it was called with. */
function fakeProbe(data: unknown) {
  const calls: unknown[][] = [];
  return { calls, client: { rpc: async (...args: unknown[]) => (calls.push(args), { data, error: null }) } };
}
const FLAGS = { messages_backlog: false, messages_failed_24h: true, webhooks_backlog: false, webhooks_failed_24h: false };
const JOB_FLAGS = { jobs_backlog: true, jobs_dead_24h: false, runner_stale: true, alerts_critical_open: false };

describe("GET /api/health (liveness)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 200 with status, uptime, and null region/release when the platform sets none", async () => {
    vi.stubEnv("VERCEL_REGION", undefined);
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", undefined);
    const res = await getHealth();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(["region", "release", "status", "timestamp", "uptime"]);
    expect(body).toMatchObject({ status: "ok", region: null, release: null });
    expect(typeof body.uptime).toBe("number");
  });

  it("reports Vercel's region and the deployed commit (R-26, R-30)", async () => {
    vi.stubEnv("VERCEL_REGION", "bom1");
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "0123456789abcdef0123456789abcdef01234567");
    const body = await (await getHealth()).json();
    expect(body.region).toBe("bom1");
    expect(body.release).toBe("0123456789abcdef0123456789abcdef01234567");
  });

  it("drops platform values that are not a region or a SHA", async () => {
    vi.stubEnv("VERCEL_REGION", "<script>");
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "not a sha");
    const body = await (await getHealth()).json();
    expect(body.region).toBeNull();
    expect(body.release).toBeNull();
  });
});

describe("GET /api/ready (readiness RPC, no service role)", () => {
  beforeEach(() => {
    state.client = anonClient();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns 200 with only the allow-listed keys, all booleans, no count and no version (admin import throws)", async () => {
    const res = await getReady();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(READY_KEYS);
    expect(body.status).toBe("ready");
    expect(body.checks).toEqual({ database: "ok", schema: "current" });
    expect(Object.keys(body.outbox).sort()).toEqual(OUTBOX_KEYS);
    for (const value of Object.values(body.outbox)) expect(typeof value).toBe("boolean");
    expect(Object.keys(body.jobs).sort()).toEqual(JOBS_KEYS);
    for (const value of Object.values(body.jobs)) expect(typeof value).toBe("boolean");
    expect(JSON.stringify(body)).not.toMatch(/"\d{6}"|latestMigration|Pending/);
    expect(typeof body.correlationId).toBe("string");
  });

  it("asks for the build's expected migration through the cookie-less client, never the cookie session", async () => {
    const probe = fakeProbe({ db: true, schema_current: true, ...FLAGS, ...JOB_FLAGS });
    state.client = probe.client;
    state.cookieClientCalls = 0;
    const body = await (await getReady()).json();
    // V2-15 15-03: the shared limiter is asked first (public.token_ip, an HMAC'd key), then the probe.
    expect(probe.calls).toEqual([
      ["rate_limit_hit", { p_policy: "public.token_ip", p_key: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      ["readiness_probe", { p_expected_migration: EXPECTED_MIGRATION }],
    ]);
    expect(state.cookieClientCalls).toBe(0);
    expect(body.outbox).toEqual({ messagesBacklog: false, messagesFailed24h: true, webhooksBacklog: false, webhooksFailed24h: false });
    expect(body.jobs).toEqual({ backlog: true, dead24h: false, runnerStale: true, alertsCriticalOpen: false });
  });

  it("04-04: job flags only as booleans; all four or none (a database behind 000039 answers jobs: null, schema behind)", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    for (const bad of [
      { ...JOB_FLAGS, jobs_backlog: 1 },
      { ...JOB_FLAGS, runner_stale: "true" },
      { ...JOB_FLAGS, alerts_critical_open: null },
      { jobs_backlog: true },
    ]) {
      state.client = fakeProbe({ db: true, schema_current: true, ...FLAGS, ...bad }).client;
      const res = await getReady();
      expect(res.status, JSON.stringify(bad)).toBe(503);
      expect((await res.json()).jobs).toBeNull();
    }
    state.client = fakeProbe({ db: true, schema_current: false, ...FLAGS }).client;
    const res = await getReady();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ checks: { database: "ok", schema: "behind" }, jobs: null });
  });

  it("is not ready (503, schema behind) when the expected migration is not applied", async () => {
    state.client = fakeProbe({ db: true, schema_current: false, ...FLAGS }).client;
    const res = await getReady();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ status: "not_ready", checks: { database: "ok", schema: "behind" } });
  });

  it("refuses an answer carrying counts instead of booleans (the 000025 shape)", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    state.client = fakeProbe({
      db: true, schema_current: true, messages_backlog: 3, messages_failed_24h: 0, webhooks_backlog: 0, webhooks_failed_24h: 0,
    }).client;
    const res = await getReady();
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/"messagesBacklog":3/);
  });

  it("reports the sink messaging provider as disabled: it sends nothing (04-03a, R-9)", async () => {
    vi.stubEnv("MESSAGING_PROVIDER", "sink");
    const body = await (await getReady()).json();
    expect(body.providers.messaging).toBe("disabled");
    // Control: a real provider with its credentials is "configured".
    vi.stubEnv("MESSAGING_PROVIDER", "msg91");
    expect((await (await getReady()).json()).providers.messaging).toBe("configured");
  });

  it("reports AI, messaging and email from the env schema, never by calling a provider", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    // The test lane: messaging dev, AI off, email disabled (03-11b).
    let body = await (await getReady()).json();
    expect(body.providers).toEqual({ ai: "disabled", messaging: "disabled", email: "disabled", billing: "off" });

    // Mailpit is a local catcher, not a configured provider.
    vi.stubEnv("EMAIL_PROVIDER", "mailpit");
    vi.stubEnv("MAILPIT_API_URL", "http://127.0.0.1:54324");
    vi.stubEnv("EMAIL_FROM", "no-reply@auth.example.com");
    body = await (await getReady()).json();
    expect(body.providers.email).toBe("disabled");

    // 04-00b: Resend with a complete (synthetic, assembled at runtime) configuration is a real provider; the probe
    // reports a boolean-like state only and calls nothing (no fetch to any Resend URL).
    const resendKey = ["re", "SyntheticReadyProbeKey00000"].join("_");
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("RESEND_API_KEY", resendKey);
    vi.stubEnv("SEND_EMAIL_HOOK_SECRET", `v1,whsec_${Buffer.from("synthetic-not-real-hook-key-32b!").toString("base64")}`);
    const resendText = await (await getReady()).text();
    expect(JSON.parse(resendText).providers.email).toBe("configured");
    expect(resendText).not.toContain(resendKey);
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes("resend"))).toEqual([]);
    // Without its key the schema refuses the configuration and the probe says disabled (fail closed).
    vi.stubEnv("RESEND_API_KEY", "");
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    body = await (await getReady()).json();
    expect(body.providers.email).toBe("disabled");

    // SES with a complete (synthetic, assembled at runtime) configuration.
    vi.stubEnv("EMAIL_PROVIDER", "ses");
    vi.stubEnv("SES_ACCESS_KEY_ID", ["AKIA", "SYNTHETIC0000000"].join(""));
    vi.stubEnv("SES_SECRET_ACCESS_KEY", "synthetic-not-real-".repeat(3));
    vi.stubEnv("SEND_EMAIL_HOOK_SECRET", `v1,whsec_${Buffer.from("synthetic-not-real-hook-key-32b!").toString("base64")}`);

    vi.stubEnv("MESSAGING_PROVIDER", "msg91");
    vi.stubEnv("MSG91_AUTH_KEY", "x");
    // 12B-01: a complete Vertex configuration (a loopback stub URL, allowed in the test tier) with the platform kill switch off in the
    // database (000166 ships ai.scribe killed, D-4) reads "killed"; with the switch on, "configured". No provider call either way.
    vi.stubEnv("AI_ENABLED", "true");
    vi.stubEnv("AI_PROVIDER", "vertex");
    vi.stubEnv("GOOGLE_VERTEX_PROJECT", "synthetic-ready-project");
    vi.stubEnv("GOOGLE_VERTEX_LOCATION", "asia-south1");
    vi.stubEnv("AI_MODEL_ID", "gemini-3.5-flash-lite");
    vi.stubEnv("AI_VERTEX_BASE_URL", "http://127.0.0.1:9");
    body = await (await getReady()).json();
    expect(body.providers).toEqual({ ai: "killed", messaging: "configured", email: "configured", billing: "off" });
    state.client = fakeProbe({ db: true, schema_current: true, ...FLAGS, ...JOB_FLAGS, ai_scribe_on: true }).client;
    body = await (await getReady()).json();
    expect(body.providers).toEqual({ ai: "configured", messaging: "configured", email: "configured", billing: "off" });
    state.client = fakeProbe({ db: true, schema_current: true, ...FLAGS, ...JOB_FLAGS, ai_scribe_on: false }).client;
    body = await (await getReady()).json();
    expect(body.providers.ai).toBe("killed");

    const providerCalls = fetchSpy.mock.calls.filter(([url]) => String(url).startsWith("http://127.0.0.1:9"));
    expect(providerCalls).toEqual([]);
  });

  it("returns 503 with no error text when the RPC fails, logging only an error code", async () => {
    const secret = "FATAL: connection to postgresql://synthetic_user:LEAK-password@internal-db:5432 failed";
    state.client = { rpc: async () => ({ data: null, error: { message: secret, code: "XX000" } }) };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const res = await getReady();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(READY_KEYS);
    expect(body).toMatchObject({ status: "not_ready", checks: { database: "error", schema: "unknown" }, outbox: null, jobs: null });
    expect(JSON.stringify(body)).not.toContain("LEAK-password");
    expect(JSON.stringify(body)).not.toContain("internal-db");

    const logged = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(logged).toContain('"event":"ready.probe_failed"');
    expect(logged).toContain('"code":"XX000"');
    expect(logged).not.toContain("LEAK-password");
  });

  it("returns 503 when the client throws, and when the RPC answers an unexpected shape", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    state.client = {
      rpc: async () => {
        throw new Error("LEAK-thrown");
      },
    };
    let res = await getReady();
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("LEAK-thrown");

    state.client = { rpc: async () => ({ data: { db: true, messages_pending: "LEAK-row" }, error: null }) };
    res = await getReady();
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("LEAK-row");
  });
});

describe("proxy: probes bypass the session refresh (T-06-19)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("bypasses Supabase auth session refresh for /api/v1 routes when the API is on", async () => {
    vi.stubEnv("API_V1_ENABLED", "true");
    const res = await proxy(new NextRequest("http://localhost:3000/api/v1/slots"));
    expect(res.status).toBe(200);
  });

  it.each(["/api/health", "/api/ready"])("passes %s straight through", async (p) => {
    const res = await proxy(new NextRequest(`http://localhost:3000${p}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});
