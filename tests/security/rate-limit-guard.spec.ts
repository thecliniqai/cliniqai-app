/**
 * V2-12A 12A-02 (D-14, P1-26): the guard manifest's rate-limit column (tests/security/guard-manifest.ts).
 *   - Static: every route and action in the D-14 list carries the same policy in its manifest row (`rateLimit` on the
 *     route row, `ACTION_RATE_LIMITS` for actions); a route row may name a policy only if it is in the list.
 *   - Behaviour: for every row with a policy, the caller's bucket is filled to the limit (the database's own key hash)
 *     and the handler or action is called: a route answers 429 with `Retry-After`, `private, no-store` and the fixed
 *     body; an action refuses with its fixed text and writes nothing. With the bucket cleared, the same call is not
 *     refused by the limiter (the control), so the refusal is the limiter's.
 * Local stack; `createClient()` is the seeded owner's own JWT client. Synthetic data and addresses only.
 */
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { RATE_LIMIT_POLICIES } from "@/lib/rate-limit/policies";
import { RATE_LIMITED_BODY } from "@/lib/rate-limit/limit";
import { ACTION_RATE_LIMITS, D14_RATE_LIMITED_ACTIONS, D14_RATE_LIMITED_ROUTES, ROUTE_GUARDS } from "./guard-manifest";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { clearBucket, fillBucket, uniqueSyntheticIp } from "../helpers/rate-limit";
import { cspReportRateKey } from "@/lib/security/csp-report";

const slot = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => slot.client };
});
vi.mock("next/headers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/headers")>();
  const store = { get: () => undefined, getAll: () => [], has: () => false, set: () => undefined, delete: () => undefined };
  return { ...actual, cookies: async () => store };
});
vi.mock("next/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/cache")>();
  return { ...actual, revalidatePath: () => undefined, revalidateTag: () => undefined };
});

import { inviteStaff, inviteStaffMemberAction, resendInvite } from "@/features/staff/actions";
import { searchTodayQueueForPalette } from "@/features/queue/actions";
import { reportClientRenderError } from "@/features/observability/actions";
import { resetClientKeyState } from "@/lib/observability/client-render-event";
import { resetSinkFloodState } from "@/lib/observability/sink";
import { LOCAL_ERROR_INGEST_KEY } from "../setup/test-env";
import { psql } from "../helpers/sql";

const ROOT = path.resolve(__dirname, "../..");
const INVITE_LIMITED = "This clinic has sent too many invitations in the last hour. Try again later.";

let owner: SeededTenant;

beforeAll(async () => {
  owner = await seedTenantWithOwner("Rate Limit Guard");
  slot.client = owner.client;
}, 60_000);

describe("D-14: the manifest names the policy of every limited surface", () => {
  it("every D-14 route has its policy in the route row, and no other route row names one", () => {
    const missing = Object.entries(D14_RATE_LIMITED_ROUTES)
      .filter(([key, policy]) => ROUTE_GUARDS[key]?.rateLimit !== policy)
      .map(([key, policy]) => `${key}: rateLimit ${String(ROUTE_GUARDS[key]?.rateLimit)} (expected ${policy})`);
    expect(missing, `D-14 routes without their rateLimit:\n${missing.join("\n")}`).toEqual([]);
    const extra = Object.entries(ROUTE_GUARDS)
      .filter(([key, g]) => g.rateLimit !== undefined && D14_RATE_LIMITED_ROUTES[key] === undefined)
      .map(([key]) => key);
    expect(extra).toEqual([]);
  });

  it("every D-14 action has its policy in ACTION_RATE_LIMITS, and nothing else is listed there", () => {
    expect(ACTION_RATE_LIMITS).toEqual(D14_RATE_LIMITED_ACTIONS);
  });
});

/** The key the database uses for this caller under `policy`'s scope (V2-14 F-1: CSP reports count in their own key space). */
function keyFor(policy: keyof typeof RATE_LIMIT_POLICIES, ip: string, route = ""): string {
  const scope = RATE_LIMIT_POLICIES[policy].scope;
  if (scope === "ip" && route.startsWith("app/api/csp-report/")) return cspReportRateKey(ip);
  return scope === "ip" ? ip : scope === "tenant" ? owner.tenantId : owner.userId;
}

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function callRoute(key: string, ip: string): Promise<Response> {
  const [file, method] = key.split("#");
  const mod = (await import(path.join(ROOT, file))) as Record<string, Handler>;
  const route = "/" + file.replace(/^app\//, "").replace(/\/route\.ts$/, "").replace("[token]", "synthetic-rate-limit-token-000000000001");
  const query = route.endsWith("/reports/view") ? "?token=synthetic-rate-limit-token-000000000001" : "?q=para";
  const req = new NextRequest(`http://localhost${route}${query}`, {
    method,
    headers: { "x-forwarded-for": ip, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
    body: method === "POST" ? JSON.stringify({ newScheduledAt: new Date(Date.now() + 86_400_000).toISOString() }) : undefined,
  });
  return mod[method](req, { params: Promise.resolve({ token: "synthetic-rate-limit-token-000000000001" }) });
}

const limitedRoutes = Object.entries(ROUTE_GUARDS)
  .filter(([, g]) => g.rateLimit !== undefined)
  .map(([key, g]) => [key, g.rateLimit!] as const);

describe("D-14 routes answer 429 once their bucket is full", () => {
  it("covers every D-14 route", () => {
    expect(limitedRoutes.map(([k]) => k).sort()).toEqual(Object.keys(D14_RATE_LIMITED_ROUTES).sort());
  });

  it.each(limitedRoutes)("%s (%s)", async (key, policy) => {
    const ip = uniqueSyntheticIp();
    fillBucket(policy, keyFor(policy, ip, key));
    try {
      const res = await callRoute(key, ip);
      expect(res.status).toBe(429);
      const retryAfter = Number(res.headers.get("retry-after"));
      expect(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= RATE_LIMIT_POLICIES[policy].windowSeconds).toBe(true);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(await res.json()).toEqual(RATE_LIMITED_BODY);
    } finally {
      clearBucket(policy, keyFor(policy, ip, key));
    }
    // Control: the bucket cleared, the limiter lets the same call through to the handler's own answer.
    expect((await callRoute(key, ip)).status).not.toBe(429);
  });
});

describe("D-14 actions refuse once their bucket is full", () => {
  const admin = getAdminClient();
  const invitations = async (email: string) =>
    (await admin.from("invitations").select("id", { count: "exact", head: true }).eq("invited_address", email)).count ?? 0;

  const runners: Record<string, () => Promise<void>> = {
    "features/staff/actions.ts#inviteStaff": async () => {
      const email = `rl-${crypto.randomUUID().slice(0, 8)}@example.test`;
      fillBucket("invite.tenant", owner.tenantId);
      expect(await inviteStaff({ email, role: "nurse" })).toEqual({ success: false, error: INVITE_LIMITED });
      expect(await invitations(email)).toBe(0);
      clearBucket("invite.tenant", owner.tenantId);
      expect(await inviteStaff({ email, role: "nurse" })).toMatchObject({ success: true });
    },
    "features/staff/actions.ts#inviteStaffMemberAction": async () => {
      const email = `rl-${crypto.randomUUID().slice(0, 8)}@example.test`;
      fillBucket("invite.tenant", owner.tenantId);
      expect(await inviteStaffMemberAction({ email, role: "nurse" })).toEqual({ success: false, error: INVITE_LIMITED });
      expect(await invitations(email)).toBe(0);
      clearBucket("invite.tenant", owner.tenantId);
    },
    "features/staff/actions.ts#resendInvite": async () => {
      const invitationId = crypto.randomUUID();
      fillBucket("invite.tenant", owner.tenantId);
      expect(await resendInvite({ invitationId })).toEqual({ success: false, error: INVITE_LIMITED });
      clearBucket("invite.tenant", owner.tenantId);
      const control = await resendInvite({ invitationId });
      expect(control).toMatchObject({ success: false });
      expect(control).not.toEqual({ success: false, error: INVITE_LIMITED });
    },
    "features/queue/actions.ts#searchTodayQueueForPalette": async () => {
      fillBucket("palette.user", owner.userId);
      expect(await searchTodayQueueForPalette("Synthetic")).toEqual({ ok: false });
      clearBucket("palette.user", owner.userId);
      expect(await searchTodayQueueForPalette("Synthetic")).toMatchObject({ ok: true });
    },
    // V2-14 000203 (06-04a): over the per-user budget the report is accepted silently and nothing reaches ops.error_events.
    "features/observability/actions.ts#reportClientRenderError": async () => {
      const report = { name: "TypeError", route: "/diag/client-error" };
      const stored = () =>
        Number(psql(`select count(*) from ops.error_events where environment = 'test' and error_name = 'client.TypeError' and route_path = '/diag/client-error'`)[0]);
      vi.stubEnv("ERROR_INGEST_KEY", LOCAL_ERROR_INGEST_KEY);
      try {
        psql(`delete from ops.error_events where environment = 'test' and error_name like 'client.%'`);
        resetSinkFloodState();
        resetClientKeyState();
        fillBucket("client_error.user", owner.userId);
        expect(await reportClientRenderError(report)).toEqual({ ok: true });
        expect(stored()).toBe(0);
        clearBucket("client_error.user", owner.userId);
        expect(await reportClientRenderError(report)).toEqual({ ok: true });
        expect(stored()).toBe(1);
      } finally {
        clearBucket("client_error.user", owner.userId);
        psql(`delete from ops.error_events where environment = 'test' and error_name like 'client.%'`);
        vi.unstubAllEnvs();
      }
    },
  };

  it("has a behavioural leg for every limited action", () => {
    expect(Object.keys(runners).sort()).toEqual(Object.keys(ACTION_RATE_LIMITS).sort());
  });

  it.each(Object.keys(ACTION_RATE_LIMITS))("%s", async (key) => {
    await runners[key]();
  });
});
