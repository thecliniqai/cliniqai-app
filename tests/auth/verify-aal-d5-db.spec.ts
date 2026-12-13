/**
 * V2-14 14-03 (lane B5), PO decision D5 (11-P4, OPEN): records the CURRENT aal2 behaviour for a clinic owner who has a
 * verified TOTP factor, exactly as implemented, so the PO decides against a tested baseline. Nothing here changes it.
 * Local stack, real GoTrue sessions, the real guards and actions (cookies behind a mocked `next/headers`). Synthetic data.
 *
 * Current behaviour (AUTH_REDESIGN §4.6 as written: aal2 for the sensitive actions only):
 *   1. After the password, GoTrue reports `nextLevel: aal2` (the login page then asks for the code) but the session it
 *      issued is already a working aal1 session: the code step is a client-side prompt, not a server gate.
 *   2. With that aal1 session every screen's guard passes: `requireServiceContext` resolves the clinic and role, the Today
 *      board reads under RLS, and a membership-sensitive action without a recent-auth step (the CLQ-19 role editor,
 *      `setMemberRoles`, PO D4) writes. No page, proxy or layout check reads `aal` for clinic users.
 *   3. Only the D-11 list (`RECENT_AUTH_ACTIONS`) asks for aal2 with a code at most 600 s old: `createApiKey` answers the
 *      "totp" step, and the database command refuses the same token (RECENT_AUTH_REQUIRED).
 *   4. Platform admins differ: every portal screen needs aal2 and two factors (features/platform/guard.ts; e2e
 *      tests/e2e/platform/access.spec.ts) and every platform RPC needs aal2 (pgTAP platform_rpcs.test.sql).
 */
import { randomUUID } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  client: null as unknown,
  jar: new Map<string, string>(),
  scope: {} as object,
}));

vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => state.client };
});

vi.mock("next/headers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/headers")>();
  return {
    ...actual,
    cookies: async () => ({
      get: (name: string) => (state.jar.has(name) ? { name, value: state.jar.get(name)! } : undefined),
      getAll: () => [...state.jar].map(([name, value]) => ({ name, value })),
      has: (name: string) => state.jar.has(name),
      set: (name: string, value: string) => {
        state.jar.set(name, value);
      },
      delete: (name: string) => {
        state.jar.delete(name);
      },
    }),
    headers: async () => state.scope,
  };
});

vi.mock("next/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/cache")>();
  return { ...actual, revalidatePath: () => undefined };
});

import { requireServiceContext } from "@/lib/auth/context";
import { getTodayBoard } from "@/features/today/queries";
import { setMemberRoles } from "@/features/staff/actions";
import { createApiKey } from "@/features/api-keys/actions";
import { storedApiKeyHash } from "@/features/api-keys/service";
import { recentAuthRefusal } from "@/lib/auth/recent-auth-rules";
import { publicEnv } from "@/lib/env";
import { psql } from "../helpers/sql";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { totpCode } from "../helpers/totp";

function request(client: TestDb) {
  state.client = client;
  state.scope = { get: () => null };
  state.jar = new Map();
}

function newClient(): TestDb {
  return createSupabaseClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as TestDb;
}

async function signIn(email: string): Promise<TestDb> {
  const client = newClient();
  const { error } = await client.auth.signInWithPassword({ email, password: seededUserPassword() });
  if (error) throw new Error(`sign-in failed: ${error.status}`);
  return client;
}

describe("14-03 D5 (OPEN): the current aal2 behaviour of an owner with a verified TOTP factor (local stack)", () => {
  let owner: SeededTenant;
  let nurseMembershipId = "";
  let aal1: TestDb;

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic D5 Aal ${randomUUID().slice(0, 6)}`);
    const nurse = await addMemberToTenant(owner.tenantId, "nurse");
    nurseMembershipId = psql(`select id from public.memberships where tenant_id = '${owner.tenantId}' and user_id = '${nurse.userId}'`)[0]!;
    // The owner enrols a TOTP factor (straight at GoTrue; the app's enrolment is covered in recent-auth-db.spec.ts).
    const enrolling = await signIn(owner.userEmail);
    const { data: enrolled, error } = await enrolling.auth.mfa.enroll({ factorType: "totp", friendlyName: "Synthetic D5" });
    if (error || !enrolled) throw new Error(`enrol failed: ${error?.status}`);
    const verified = await enrolling.auth.mfa.challengeAndVerify({ factorId: enrolled.id, code: totpCode(enrolled.totp.secret) });
    if (verified.error) throw new Error(`verify failed: ${verified.error.status}`);
    expect(psql(`select count(*) from auth.mfa_factors where user_id = '${owner.userId}' and status = 'verified'`)).toEqual(["1"]);
    // A new device: the password only (what the login form holds before its code step).
    aal1 = await signIn(owner.userEmail);
  }, 60_000);

  afterAll(() => {
    state.client = null;
  });

  it("1. the password alone yields a working aal1 session; GoTrue only reports that aal2 is available", async () => {
    const { data: claims } = await aal1.auth.getClaims();
    expect(claims?.claims.aal).toBe("aal1");
    const { data: level } = await aal1.auth.mfa.getAuthenticatorAssuranceLevel();
    expect(level).toMatchObject({ currentLevel: "aal1", nextLevel: "aal2" });
    expect((await aal1.rpc("session_is_live")).data).toBe(true);
  });

  it("2. every-screen guards pass at aal1: the service context resolves and the Today board reads under RLS", async () => {
    request(aal1);
    const ctx = await requireServiceContext("appointments:view");
    expect(ctx).toMatchObject({ tenantId: owner.tenantId, userId: owner.userId });
    expect(ctx.roles).toContain("owner");
    const board = await getTodayBoard(ctx);
    expect(board.ok).toBe(true);
  }, 30_000);

  it("2b. a sensitive action without a recent-auth step (role editor, PO D4) writes at aal1", async () => {
    request(aal1);
    const result = await setMemberRoles({ membershipId: nurseMembershipId, roles: ["doctor"], expectedRoles: ["nurse"] }, randomUUID());
    expect(result).toMatchObject({ ok: true });
    expect(psql(`select array_to_string(roles, ',') from public.memberships where id = '${nurseMembershipId}'`)).toEqual(["doctor"]);
  }, 30_000);

  it("3. a D-11 action asks for the code at aal1 (fresh password not enough), in the app and in the database", async () => {
    request(aal1);
    expect(recentAuthRefusal(await createApiKey("Synthetic D5 key", ["slots:read"]))).toBe("totp");
    const hex = randomUUID().replace(/-/g, "");
    const { error } = await (aal1.rpc as unknown as (f: string, a: Record<string, unknown>) => Promise<{ error: { code?: string; message?: string } | null }>)(
      "api_key_create",
      {
        p_tenant_id: owner.tenantId,
        p_name: "Synthetic D5 direct",
        p_scopes: ["slots:read"],
        p_key_prefix: `clq_live_${hex.slice(0, 7)}`,
        p_key_hash: storedApiKeyHash(`clq_live_${hex}${hex.slice(0, 16)}`),
        p_last4: hex.slice(-4),
      },
    );
    expect(`${error?.code}:${error?.message}`).toBe("P0001:RECENT_AUTH_REQUIRED");
    expect(psql(`select count(*) from public.api_keys where tenant_id = '${owner.tenantId}'`)).toEqual(["0"]);
  }, 30_000);
});
