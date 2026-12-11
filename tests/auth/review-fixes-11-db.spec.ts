/**
 * V2-11 11-07 (review fixes, 11-REVIEW.md triage; migration 000175), local stack, real GoTrue tokens:
 *   - HIGH-1: the D-11 checks hold in the database too: with an 11-minute-old password the same token that the app refuses is
 *     refused by PostgREST (api_key_create, webhook_subscription_create, api_v1_set_enabled, set_ai_opt_in, transfer_ownership:
 *     RECENT_AUTH_REQUIRED; a direct INSERT into api_keys / webhook_subscriptions: 42501); a fresh password passes both.
 *   - HIGH-2 (11-07b): a factor enrolled through GoTrue on an unattended session (password 11 minutes old) reaches aal2 with a
 *     fresh code, yet neither the app gate nor the database accept it, at any factor age (moved back 25 h: still refused); the
 *     password and a code (`password_totp`) prove it.
 *   - L-2: demoting an admin (updateStaffMember) needs recent authentication; nothing changes without it.
 *   - MEDIUM-1: re-authentication stops after 10 attempts of one session (rate_limited, GoTrue not asked), another session of the
 *     same user still gets its own budget; the email-change confirmation shares the buckets.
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

import { RECENT_AUTH_MESSAGES, recentAuthRefusal } from "@/lib/auth/recent-auth-rules";
import { createApiKey } from "@/features/api-keys/actions";
import { storedApiKeyHash } from "@/features/api-keys/service";
import { updateStaffMember } from "@/features/settings/actions";
import { confirmEmailChangeAction, reauthenticateAction } from "@/features/auth/security-actions";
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

async function sessionIdOf(client: TestDb): Promise<string> {
  const { data } = await client.auth.getClaims();
  return String(data?.claims.session_id);
}

/** Ages every amr entry of the client's session by `seconds` and refreshes it, so its token carries the old timestamps. */
async function age(client: TestDb, seconds: number): Promise<void> {
  psql(`update auth.mfa_amr_claims set updated_at = now() - interval '${seconds} seconds' where session_id = '${await sessionIdOf(client)}'`);
  const { error } = await client.auth.refreshSession();
  if (error) throw new Error(`refresh failed: ${error.status}`);
}

/** The database's answer to a direct RPC: its message, or "ok". */
async function rpcAnswer(client: TestDb, fn: string, args: Record<string, unknown>): Promise<string> {
  const { error } = await (client.rpc as unknown as (f: string, a: Record<string, unknown>) => Promise<{ error: { message?: string; code?: string } | null }>)(fn, args);
  return error ? `${error.code}:${error.message}` : "ok";
}

function keyArgs(tenantId: string, tag: string): Record<string, unknown> {
  const hex = randomUUID().replace(/-/g, "");
  return {
    p_tenant_id: tenantId,
    p_name: `Synthetic ${tag}`,
    p_scopes: ["slots:read"],
    p_key_prefix: `clq_live_${hex.slice(0, 7)}`,
    p_key_hash: storedApiKeyHash(`clq_live_${hex}${hex.slice(0, 16)}`),
    p_last4: hex.slice(-4),
  };
}

describe("V2-11 11-07: D-11 in the database, young factors, demotion, re-auth limits (local stack)", () => {
  let owner: SeededTenant;

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic Review Fixes 11 ${randomUUID().slice(0, 6)}`);
  }, 60_000);

  afterAll(() => {
    state.client = null;
  });

  it("HIGH-1: an 11-minute-old password is refused by PostgREST itself (RPCs and direct INSERTs); a fresh one passes", async () => {
    const stale = await signIn(owner.userEmail);
    await age(stale, 11 * 60);
    const t = owner.tenantId;
    expect(await rpcAnswer(stale, "api_key_create", keyArgs(t, "stale key"))).toBe("P0001:RECENT_AUTH_REQUIRED");
    expect(await rpcAnswer(stale, "webhook_subscription_create", { p_tenant_id: t, p_endpoint_url: "https://hooks.example.com/stale", p_event_types: ["patient.created"] })).toBe(
      "P0001:RECENT_AUTH_REQUIRED",
    );
    expect(await rpcAnswer(stale, "api_v1_set_enabled", { p_tenant_id: t, p_enabled: true })).toBe("P0001:RECENT_AUTH_REQUIRED");
    expect(await rpcAnswer(stale, "set_ai_opt_in", { p_tenant: t, p_enabled: false, p_terms_version: null })).toBe("P0001:RECENT_AUTH_REQUIRED");
    expect(await rpcAnswer(stale, "transfer_ownership", { p_tenant_id: t, p_membership_id: randomUUID(), p_step_down: false, p_client_request_id: randomUUID() })).toBe(
      "P0001:RECENT_AUTH_REQUIRED",
    );
    const direct = await (stale.from("api_keys") as unknown as { insert: (r: object) => Promise<{ error: { code?: string } | null }> }).insert({
      tenant_id: t,
      name: "Synthetic direct",
      key_prefix: "clq_live_0000000",
      key_hash: "0".repeat(64),
      created_by: owner.userId,
      scopes: ["slots:read"],
      last4: "0000",
    });
    expect(direct.error?.code).toBe("42501");
    const hook = await (stale.from("webhook_subscriptions") as unknown as { insert: (r: object) => Promise<{ error: { code?: string } | null }> }).insert({
      tenant_id: t,
      endpoint_url: "https://hooks.example.com/direct",
      event_types: ["patient.created"],
      signing_secret: `whsec_${"ab".repeat(24)}`,
    });
    expect(hook.error?.code).toBe("42501");
    expect(psql(`select count(*) from public.api_keys where tenant_id = '${t}'`)).toEqual(["0"]);

    // The same user after a password re-entry through the app: the new session's token satisfies the database (D-11 end to end).
    request(stale);
    expect(await reauthenticateAction({ method: "password", password: seededUserPassword() })).toEqual({ ok: true });
    expect(await rpcAnswer(stale, "api_key_create", keyArgs(t, "after reauth"))).toBe("ok");
  }, 60_000);

  it("HIGH-2 / 11-07b: a factor enrolled on an unattended session gives nothing (app and database), however old; the password and a code prove it", async () => {
    const victim = await seedTenantWithOwner(`Synthetic Young Factor ${randomUUID().slice(0, 6)}`);
    const session = await signIn(victim.userEmail);
    await age(session, 11 * 60);
    // The attacker enrols their own factor straight at GoTrue (no app gate on this path) and reaches aal2 with a fresh code.
    const { data: enrolled, error: enrolError } = await session.auth.mfa.enroll({ factorType: "totp", friendlyName: "Synthetic attacker" });
    expect(enrolError).toBeNull();
    const verified = await session.auth.mfa.challengeAndVerify({ factorId: enrolled!.id, code: totpCode(enrolled!.totp.secret) });
    expect(verified.error).toBeNull();
    expect((await session.auth.getClaims()).data?.claims.aal).toBe("aal2");

    request(session);
    const refused = await createApiKey("Synthetic young factor key", ["slots:read"]);
    expect(recentAuthRefusal(refused)).toBe("password_totp");
    expect(await rpcAnswer(session, "api_key_create", keyArgs(victim.tenantId, "young factor"))).toBe("P0001:RECENT_AUTH_REQUIRED");

    // 11-07b: the same factor 25 h old (the session's password still predates the enrolment by more than 600 s), the same fresh code:
    // still refused by both (11-07 accepted it here).
    psql(`update auth.mfa_factors set created_at = now() - interval '25 hours' where id = '${enrolled!.id}'`);
    psql(`update auth.mfa_amr_claims set updated_at = now() - interval '26 hours' where session_id = '${await sessionIdOf(session)}' and authentication_method = 'password'`);
    expect((await session.auth.refreshSession()).error).toBeNull();
    request(session);
    expect(recentAuthRefusal(await createApiKey("Synthetic old factor key", ["slots:read"]))).toBe("password_totp");
    expect(await rpcAnswer(session, "api_key_create", keyArgs(victim.tenantId, "old factor"))).toBe("P0001:RECENT_AUTH_REQUIRED");

    // Control: the owner proves the password and a code; app and database accept.
    request(session);
    expect(await reauthenticateAction({ method: "password_totp", password: seededUserPassword(), code: totpCode(enrolled!.totp.secret) })).toEqual({ ok: true });
    request(session);
    expect(await createApiKey("Synthetic proven factor key", ["slots:read"])).toMatchObject({ success: true });
    expect(await rpcAnswer(session, "api_key_create", keyArgs(victim.tenantId, "proven factor"))).toBe("ok");
  }, 90_000);

  it("11-07b: PostgREST refuses an admin invitation, an admin suspension and a webhook re-enable with an 11-minute-old password; disabling is free", async () => {
    const t = owner.tenantId;
    const admin = await addMemberToTenant(t, "admin");
    const membershipId = psql(`select id from public.memberships where tenant_id = '${t}' and user_id = '${admin.userId}'`)[0]!;
    const stale = await signIn(owner.userEmail);
    await age(stale, 11 * 60);
    const address = `recheck-${randomUUID().slice(0, 8)}@example.com`;
    expect(await rpcAnswer(stale, "invite_staff", { p_tenant: t, p_email: address, p_role: "admin" })).toBe("P0001:RECENT_AUTH_REQUIRED");
    // CLQ-19 (000199): an owner invitation is refused outright; the role-list signature keeps the admin rule (PostgREST picks it by p_roles).
    expect(await rpcAnswer(stale, "invite_staff", { p_tenant: t, p_email: address, p_role: "owner" })).toBe("P0001:OWNER_VIA_TRANSFER");
    expect(await rpcAnswer(stale, "invite_staff", { p_tenant: t, p_email: address, p_roles: ["doctor", "admin"] })).toBe("P0001:RECENT_AUTH_REQUIRED");
    expect(psql(`select count(*) from public.invitations where invited_address = '${address}'`)).toEqual(["0"]);
    expect(await rpcAnswer(stale, "suspend_member", { p_tenant_id: t, p_membership_id: membershipId, p_client_request_id: randomUUID() })).toBe(
      "P0001:RECENT_AUTH_REQUIRED",
    );
    expect(psql(`select status from public.memberships where id = '${membershipId}'`)).toEqual(["active"]);

    const fresh = await signIn(owner.userEmail);
    const { data: hook, error: hookError } = await (fresh.rpc as unknown as (f: string, a: object) => Promise<{ data: { id: string } | null; error: unknown }>)(
      "webhook_subscription_create",
      { p_tenant_id: t, p_endpoint_url: "https://hooks.example.com/recheck", p_event_types: ["patient.created"] },
    );
    expect(hookError).toBeNull();
    const subs = stale.from("webhook_subscriptions") as unknown as {
      update: (r: object) => { eq: (c: string, v: string) => { select: (c: string) => Promise<{ data: unknown[] | null; error: { message?: string } | null }> } };
    };
    const off = await subs.update({ is_active: false }).eq("id", hook!.id).select("id");
    expect(off.error).toBeNull();
    expect(off.data).toHaveLength(1);
    const on = await subs.update({ is_active: true }).eq("id", hook!.id).select("id");
    expect(on.error?.message).toBe("RECENT_AUTH_REQUIRED");
    expect(psql(`select is_active from public.webhook_subscriptions where id = '${hook!.id}'`)).toEqual(["f"]);
    const freshSubs = fresh.from("webhook_subscriptions") as unknown as typeof subs;
    expect((await freshSubs.update({ is_active: true }).eq("id", hook!.id).select("id")).error).toBeNull();
    expect(psql(`select is_active from public.webhook_subscriptions where id = '${hook!.id}'`)).toEqual(["t"]);
  }, 60_000);

  it("L-2: demoting an admin needs recent authentication; nothing changes without it", async () => {
    const admin = await addMemberToTenant(owner.tenantId, "admin");
    const membershipId = psql(`select id from public.memberships where tenant_id = '${owner.tenantId}' and user_id = '${admin.userId}'`)[0]!;
    const input = { membership_id: membershipId, full_name: "Synthetic Admin Renamed", role: "doctor", default_specialty: "general_physician" } as never;
    const stale = await signIn(owner.userEmail);
    await age(stale, 11 * 60);
    request(stale);
    const refused = await updateStaffMember(input);
    expect(refused).toMatchObject({ success: false, error: RECENT_AUTH_MESSAGES.password });
    // Nothing of the edit was written (the app gate runs before the profile update; the database alone would refuse only the role).
    expect(psql(`select role || '|' || coalesce(full_name = 'Synthetic Admin Renamed', false)::text from public.memberships where id = '${membershipId}'`)).toEqual(["admin|false"]);
    request(await signIn(owner.userEmail));
    expect(await updateStaffMember(input)).toMatchObject({ success: true });
    expect(psql(`select role from public.memberships where id = '${membershipId}'`)).toEqual(["doctor"]);
  }, 60_000);

  it("MEDIUM-1: 10 re-auth attempts per session, then rate_limited without asking GoTrue; another session has its own budget", async () => {
    const member = await seedTenantWithOwner(`Synthetic Reauth Limit ${randomUUID().slice(0, 6)}`);
    const first = await signIn(member.userEmail);
    // The limiter's windows are fixed 10-minute buckets aligned to the epoch (000160): eleven attempts that straddle a boundary land in two
    // buckets and the eleventh is not limited (CI 46553468506, V2-13 forward-fix). Start the attempts well inside one window.
    const windowMs = 600_000;
    const left = windowMs - (Date.now() % windowMs);
    if (left < 90_000) await new Promise((resolve) => setTimeout(resolve, left + 1_000));
    for (let i = 0; i < 10; i += 1) {
      request(first);
      expect(await reauthenticateAction({ method: "password", password: "not-the-password-1" })).toMatchObject({ ok: false, code: "invalid_credentials" });
    }
    request(first);
    expect(await reauthenticateAction({ method: "password", password: seededUserPassword() })).toMatchObject({ ok: false, code: "rate_limited" });
    request(first);
    expect(await confirmEmailChangeAction({ newEmail: `limit-${randomUUID().slice(0, 6)}@example.com`, currentCode: "123456", newCode: "123456" })).toMatchObject({
      ok: false,
      code: "rate_limited",
    });
    // Ten wrong attempts recorded no re-auth event; the right password on another session (own bucket) still works.
    const second = await signIn(member.userEmail);
    request(second);
    expect(await reauthenticateAction({ method: "password", password: seededUserPassword() })).toEqual({ ok: true });
  }, 180_000);
});
