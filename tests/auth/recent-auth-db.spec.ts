/**
 * V2-11 11-04 (D-11, AUTH_REDESIGN §3.5 / §4.6; T-11-05, T-11-06; AUTH-08 clinic side): the recent-authentication gate on
 * every entry point of `RECENT_AUTH_ACTIONS` (lib/auth/sensitive-actions.ts), with real sessions on the local stack, and the
 * account security actions it relies on (TOTP enrol / step-up / unenrol, password re-entry, auth events). Synthetic data.
 *
 * - every listed entry point has a case here (a new entry without one fails), and each refuses a session whose password is
 *   11 minutes old with RECENT_AUTH_REQUIRED (server-side: nothing of the action body ran), and gets past the gate with a
 *   fresh one (control);
 * - a user with a verified TOTP factor: an aal1 session with a fresh password is refused and asked for the code; after
 *   `reauthenticateAction({ method: "totp" })` with the helper's RFC 6238 code (aal2) the same call passes;
 * - a password re-entry replaces the stale session (the old one is gone from auth.sessions) and the call passes;
 * - enrolment through the actions verifies the factor (my_account_security shows it), turning it off needs the fresh code;
 * - each step writes its ops.auth_events row (sign-in, re-auth, enrol, unenrol) for the caller only.
 */
import { randomUUID } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  client: null as unknown,
  jar: new Map<string, string>(),
  scope: {} as object,
  calls: [] as string[],
}));

/** Records every data access (`from:`, `rpc:`). */
function counted(client: unknown): unknown {
  return new Proxy(client as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "from" || prop === "rpc") {
        return (name: string, ...rest: unknown[]) => {
          state.calls.push(`${String(prop)}:${name}`);
          return (value as (...a: unknown[]) => unknown).call(target, name, ...rest);
        };
      }
      if (prop === "storage" || prop === "schema") state.calls.push(String(prop));
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => counted(state.client) };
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

import { RECENT_AUTH_ACTIONS } from "@/lib/auth/sensitive-actions";
import { RECENT_AUTH_MESSAGES, recentAuthRefusal } from "@/lib/auth/recent-auth-rules";
import { GET as dpdpExport } from "@/app/api/patients/[id]/export/route";
import { inviteStaff, reactivateStaffAction, removeStaff, resendInvite, suspendStaffAction, transferOwnershipAction } from "@/features/staff/actions";
import { createApiKey, revokeApiKey, setApiEnabled } from "@/features/api-keys/actions";
import { createWebhookSubscription, deleteWebhookSubscription, rotateWebhookSecret } from "@/features/webhooks/actions";
import { setAiOptIn } from "@/features/ai/opt-in-action";
import { activateSignatureAction } from "@/features/signatures/actions";
import { cancelSubscriptionAction, startReplacementAction, verifyReplacementAction } from "@/features/subscriptions/commands";
import {
  reauthenticateAction,
  recordSignInAction,
  requestEmailChangeAction,
  startTotpEnrolmentAction,
  unenrolTotpAction,
  verifyTotpEnrolmentAction,
} from "@/features/auth/security-actions";
import { publicEnv } from "@/lib/env";
import { psql } from "../helpers/sql";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { totpCode } from "../helpers/totp";
import { timeTravelSessions } from "../helpers/session-time-travel";

type Call = () => Promise<unknown>;

/** One case per listed entry point, with inputs that pass any validation before the gate. */
const CASES: Record<string, Call> = {
  "features/staff/actions.ts#transferOwnershipAction": () => transferOwnershipAction({ membershipId: randomUUID(), stepDown: false }, randomUUID()),
  "features/api-keys/actions.ts#createApiKey": () => createApiKey("Synthetic recent-auth key", ["slots:read"]),
  "features/api-keys/actions.ts#revokeApiKey": () => revokeApiKey(randomUUID()),
  "features/api-keys/actions.ts#setApiEnabled": () => setApiEnabled(false),
  "features/webhooks/actions.ts#createWebhookSubscription": () =>
    createWebhookSubscription({ endpointUrl: "https://hooks.example.com/synthetic-recent", eventTypes: ["patient.created"] }),
  "features/webhooks/actions.ts#deleteWebhookSubscription": () => deleteWebhookSubscription(randomUUID()),
  "features/webhooks/actions.ts#rotateWebhookSecret": () => rotateWebhookSecret(randomUUID()),
  // V2-11 merge (12B FF-1): the owner's AI opt-out (a passing control turns AI off for the synthetic clinic: no other case reads it).
  "features/ai/opt-in-action.ts#setAiOptIn": () => setAiOptIn({ enabled: false }),
  // CLQ-32 (D3): activating a new signature (CLQ-37: the owner here practises by default, so past the gate the action finds no pending image, nothing written).
  "features/signatures/actions.ts#activateSignatureAction": () => activateSignatureAction({ sha256: "0".repeat(64) }),
  // V2-13b 13B-05: the owner's cancel and mandate changes (a passing control cancels the synthetic clinic's trial, or opens a Fake
  // replacement checkout; verify refuses the forged signature after the gate).
  "features/subscriptions/commands.ts#cancelSubscriptionAction": () => cancelSubscriptionAction({}),
  "features/subscriptions/commands.ts#startReplacementAction": () => startReplacementAction("change_method"),
  "features/subscriptions/commands.ts#verifyReplacementAction": () =>
    verifyReplacementAction({ paymentId: "pay_Synthetic13b05", subscriptionId: "sub_Synthetic13b05", signature: "0".repeat(64) }),
  "app/api/patients/[id]/export/route.ts#GET": () => {
    const id = randomUUID();
    return dpdpExport(new NextRequest(`http://127.0.0.1:3000/api/patients/${id}/export`), { params: Promise.resolve({ id }) });
  },
  "features/auth/security-actions.ts#requestEmailChangeAction": () => requestEmailChangeAction({ newEmail: `recent-${randomUUID().slice(0, 8)}@example.com` }),
  "features/auth/security-actions.ts#unenrolTotpAction": () => unenrolTotpAction({ factorId: randomUUID() }),
  // V2-11 11-07 (review L-2): removing an admin of the clinic (seeded in beforeAll; the passing control removes it).
  "features/staff/actions.ts#removeStaff": () => removeStaff({ membershipId: adminTarget.membershipId, reason: "Synthetic recent-auth removal" }),
  // V2-11 11-07 (review HIGH-2): enrolling a factor (the passing control of start leaves an unverified factor, removed by the next start).
  "features/auth/security-actions.ts#startTotpEnrolmentAction": () => startTotpEnrolmentAction(),
  "features/auth/security-actions.ts#verifyTotpEnrolmentAction": () => verifyTotpEnrolmentAction({ factorId: randomUUID(), code: "123456" }),
  // V2-11 11-07b: an admin invitation (the control sends one to a fresh synthetic address), the resend of a pending admin invitation, and
  // suspending / reactivating an admin (each its own seeded target).
  "features/staff/actions.ts#inviteStaff": () => inviteStaff({ email: `recent-admin-${randomUUID().slice(0, 8)}@example.com`, role: "admin" }),
  "features/staff/actions.ts#resendInvite": () => resendInvite({ invitationId: adminTarget.invitationId }),
  "features/staff/actions.ts#suspendStaffAction": () => suspendStaffAction({ membershipId: adminTarget.suspendId }, randomUUID()),
  "features/staff/actions.ts#reactivateStaffAction": () => reactivateStaffAction({ membershipId: adminTarget.reactivateId }, randomUUID()),
};

/** 11-07b: entries whose database command is the gate: the one RPC the stale call may reach, and the target's status it must leave unchanged. */
const DB_GATED: Record<string, { rpc: string; target: () => string; status: string }> = {
  "features/staff/actions.ts#suspendStaffAction": { rpc: "rpc:suspend_member", target: () => adminTarget.suspendId, status: "active" },
  "features/staff/actions.ts#reactivateStaffAction": { rpc: "rpc:reactivate_member", target: () => adminTarget.reactivateId, status: "suspended" },
};

/** The admins the removeStaff / suspend / reactivate cases act on and the admin invitation the resend case re-issues (owner/admin targets need recent authentication). */
const adminTarget = { membershipId: "", suspendId: "", reactivateId: "", invitationId: "" };

const ENTRIES = Object.entries(RECENT_AUTH_ACTIONS).flatMap(([action, spec]) => spec.entries.map((entry) => ({ action, entry, level: spec.level })));

async function outcome(call: Call): Promise<unknown> {
  const value = await call();
  if (value instanceof Response) {
    const text = await value.text();
    try {
      return { status: value.status, ...(JSON.parse(text) as object) };
    } catch {
      return { status: value.status, text };
    }
  }
  return value;
}

function request(client: TestDb) {
  state.client = client;
  state.scope = { get: () => null };
  state.jar = new Map();
  state.calls = [];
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

function events(userId: string): string[] {
  return psql(`select event || ':' || coalesce(method, '-') || ':' || coalesce(aal, '-') from ops.auth_events where user_id = '${userId}' order by id`);
}

describe("V2-11 11-04 D-11: recent authentication on every listed entry point (local stack)", () => {
  let owner: SeededTenant;
  let stale: TestDb;
  let fresh: TestDb;

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic Recent Auth ${randomUUID().slice(0, 6)}`);
    const admin = await addMemberToTenant(owner.tenantId, "admin");
    adminTarget.membershipId = psql(`select id from public.memberships where tenant_id = '${owner.tenantId}' and user_id = '${admin.userId}'`)[0]!;
    const toSuspend = await addMemberToTenant(owner.tenantId, "admin");
    adminTarget.suspendId = psql(`select id from public.memberships where tenant_id = '${owner.tenantId}' and user_id = '${toSuspend.userId}'`)[0]!;
    const toReactivate = await addMemberToTenant(owner.tenantId, "admin");
    adminTarget.reactivateId = psql(
      `update public.memberships set status = 'suspended' where tenant_id = '${owner.tenantId}' and user_id = '${toReactivate.userId}' returning id`,
    )[0]!;
    adminTarget.invitationId = psql(
      `insert into public.invitations (tenant_id, role, invited_address, expires_at, created_by) values ('${owner.tenantId}', 'admin', 'recent-resend-${randomUUID().slice(0, 8)}@example.com', now() + interval '72 hours', '${owner.userId}') returning id`,
    )[0]!;
    stale = await signIn(owner.userEmail);
    await age(stale, 11 * 60);
    fresh = await signIn(owner.userEmail);
  }, 60_000);

  afterAll(() => {
    state.client = null;
  });

  it("every listed entry point has a case here, and every case is listed", () => {
    expect(Object.keys(CASES).sort()).toEqual(ENTRIES.map((e) => e.entry).sort());
  });

  it.each(ENTRIES)("password 11 minutes old: $entry ($level) is refused with RECENT_AUTH_REQUIRED, nothing of its body ran", async ({ entry }) => {
    request(stale);
    const answer = await outcome(CASES[entry]!);
    expect(recentAuthRefusal(answer), JSON.stringify(answer).slice(0, 300)).toBe("password");
    if (entry.startsWith("app/")) expect(answer).toMatchObject({ status: 403, reason: "RECENT_AUTH_REQUIRED" });
    // The gate's own reads: the session checks, the factor, and the target's role (a membership, or 11-07b an invitation) under RLS.
    const gate = ["from:memberships", "from:invitations", "rpc:session_is_live", "rpc:my_tenant_access", "rpc:my_totp_factor"];
    // 11-07b: suspend / reactivate are gated by their database command (it refuses after locking the target and rolls back).
    const dbGate = DB_GATED[entry];
    const body = state.calls.filter((c) => !gate.includes(c) && c !== dbGate?.rpc);
    expect(body, "nothing of the action body ran").toEqual([]);
    if (dbGate) expect(psql(`select status from public.memberships where id = '${dbGate.target()}'`), "the database refused and wrote nothing").toEqual([dbGate.status]);
    expect(state.calls).toContain("rpc:my_totp_factor");
  }, 30_000);

  it.each(ENTRIES)("control, password just entered: $entry gets past the gate", async ({ entry }) => {
    request(fresh);
    const answer = await outcome(CASES[entry]!);
    expect(recentAuthRefusal(answer), JSON.stringify(answer).slice(0, 300)).toBeNull();
  }, 30_000);

  it("a password re-entry replaces the stale session (the old one ends) and the same call then passes; auth.reauthenticated recorded", async () => {
    const client = await signIn(owner.userEmail);
    await age(client, 11 * 60);
    const oldSession = await sessionIdOf(client);
    request(client);
    expect(recentAuthRefusal(await createApiKey("Synthetic before reauth", ["slots:read"]))).toBe("password");

    request(client);
    expect(await reauthenticateAction({ method: "password", password: "not-the-password-1" })).toMatchObject({ ok: false, code: "invalid_credentials" });
    request(client);
    expect(await reauthenticateAction({ method: "password", password: seededUserPassword() })).toEqual({ ok: true });
    expect(psql(`select count(*) from auth.sessions where id = '${oldSession}'`)).toEqual(["0"]);
    expect(await sessionIdOf(client)).not.toBe(oldSession);

    request(client);
    expect(await createApiKey("Synthetic after reauth", ["slots:read"])).toMatchObject({ success: true });
    expect(events(owner.userId)).toContain("auth.reauthenticated:password:aal1");
  }, 60_000);

  describe("session policy at GoTrue (D-8): the token hook refuses the refresh, sess_iat stamped", () => {
    it("a fresh session's token carries sess_iat = its creation; 15 days old or 8 idle days: the refresh is refused (403)", async () => {
      const member = await seedTenantWithOwner(`Synthetic Session Policy ${randomUUID().slice(0, 6)}`);
      const client = await signIn(member.userEmail);
      const { data } = await client.auth.getClaims();
      const created = psql(`select floor(extract(epoch from created_at))::bigint from auth.sessions where id = '${data?.claims.session_id}'`)[0];
      expect(String((data?.claims as Record<string, unknown>).sess_iat)).toBe(created);
      expect((await client.auth.refreshSession()).error).toBeNull(); // a fresh session refreshes

      timeTravelSessions(member.userId, { createdDaysAgo: 15, refreshedDaysAgo: 0 });
      const old = await client.auth.refreshSession();
      expect(old.error?.status).toBe(403);
      expect(old.data.session).toBeNull();

      const idle = await signIn(member.userEmail);
      timeTravelSessions(member.userId, { createdDaysAgo: 9, refreshedDaysAgo: 8 });
      const refused = await idle.auth.refreshSession();
      expect(refused.error?.status).toBe(403);

      const recent = await signIn(member.userEmail);
      timeTravelSessions(member.userId, { createdDaysAgo: 13, refreshedDaysAgo: 6 });
      expect((await recent.auth.refreshSession()).error).toBeNull(); // inside both limits
    }, 60_000);
  });

  describe("an owner with TOTP (AUTH §4.6)", () => {
    let totpOwner: SeededTenant;
    let client: TestDb;
    let secret = "";
    let factorId = "";

    beforeAll(async () => {
      totpOwner = await seedTenantWithOwner(`Synthetic Recent TOTP ${randomUUID().slice(0, 6)}`);
      client = await signIn(totpOwner.userEmail);
    }, 60_000);

    it("enrols through the actions: QR and key, the first code verifies, the session is aal2 and the factor is listed", async () => {
      request(client);
      const started = await startTotpEnrolmentAction();
      if (!started.ok) throw new Error(started.message);
      expect(started.qrCode).toMatch(/^data:image\/svg\+xml/);
      secret = started.secret;
      factorId = started.factorId;

      request(client);
      const wrong = totpCode(secret) === "000000" ? "111111" : "000000";
      expect(await verifyTotpEnrolmentAction({ factorId, code: wrong })).toMatchObject({ ok: false, code: "invalid_code" });
      request(client);
      expect(await verifyTotpEnrolmentAction({ factorId, code: totpCode(secret) })).toEqual({ ok: true });
      const { data: claims } = await client.auth.getClaims();
      expect(claims?.claims.aal).toBe("aal2");
      const { data } = await client.rpc("my_account_security");
      expect((data as { totp: { factor_id: string } | null }).totp?.factor_id).toBe(factorId);
      expect(events(totpOwner.userId)).toEqual(["auth.mfa_enrolled:totp:aal2"]);
    }, 60_000);

    it("a fresh password alone (aal1) is refused and asked for the code; the code (aal2) lets the same call through", async () => {
      const aal1 = await signIn(totpOwner.userEmail);
      request(aal1);
      const refused = await createApiKey("Synthetic TOTP key", ["slots:read"]);
      expect(recentAuthRefusal(refused)).toBe("totp");
      expect(refused).toMatchObject({ success: false, error: RECENT_AUTH_MESSAGES.totp });
      // A TOTP user cannot re-enter the password instead (it would lower the session).
      request(aal1);
      expect(await reauthenticateAction({ method: "password", password: seededUserPassword() })).toMatchObject({ ok: false, code: "invalid_input" });

      request(aal1);
      expect(await reauthenticateAction({ method: "totp", code: totpCode(secret) })).toEqual({ ok: true });
      request(aal1);
      expect(await createApiKey("Synthetic TOTP key", ["slots:read"])).toMatchObject({ success: true });
      expect(events(totpOwner.userId)).toContain("auth.reauthenticated:totp:aal2");
    }, 60_000);

    it("11-07b: a device whose session is older than the factor is asked for the password AND a code; both prove it", async () => {
      const older = await signIn(totpOwner.userEmail);
      await age(older, 30 * 60); // its password sign-in 30 minutes back: before the factor's enrolment - 600 s
      request(older);
      const refused = await createApiKey("Synthetic second device key", ["slots:read"]);
      expect(recentAuthRefusal(refused)).toBe("password_totp");
      expect(refused).toMatchObject({ success: false, error: RECENT_AUTH_MESSAGES.password_totp });
      // The code alone is not enough on that session (aal2, but no password since the enrolment); the password alone is refused.
      request(older);
      expect(await reauthenticateAction({ method: "password", password: seededUserPassword() })).toMatchObject({ ok: false, code: "invalid_input" });
      request(older);
      expect(await reauthenticateAction({ method: "password_totp", password: "not-the-password-1", code: totpCode(secret) })).toMatchObject({
        ok: false,
        code: "invalid_credentials",
      });
      request(older);
      expect(await reauthenticateAction({ method: "password_totp", password: seededUserPassword(), code: totpCode(secret) })).toEqual({ ok: true });
      expect((await older.auth.getClaims()).data?.claims.aal).toBe("aal2");
      request(older);
      expect(await createApiKey("Synthetic second device key", ["slots:read"])).toMatchObject({ success: true });
      expect(events(totpOwner.userId).slice(-2)).toEqual(["auth.reauthenticated:password:aal1", "auth.reauthenticated:totp:aal2"]);
    }, 60_000);

    it("an aal2 session whose code is 11 minutes old is refused again", async () => {
      // 11-07 (HIGH-2): the clock moves for the factor too (its enrolment stays after the session's password, as in real time).
      psql(`update auth.mfa_factors set created_at = created_at - interval '11 minutes' where id = '${factorId}'`);
      await age(client, 11 * 60);
      request(client);
      expect(recentAuthRefusal(await createApiKey("Synthetic stale TOTP key", ["slots:read"]))).toBe("totp");
    }, 30_000);

    it("turning TOTP off needs the fresh code; then the factor is gone and the event written", async () => {
      request(client);
      const refused = await unenrolTotpAction({ factorId });
      expect(refused).toMatchObject({ ok: false, code: "recent_auth_required", message: RECENT_AUTH_MESSAGES.totp });
      expect(recentAuthRefusal(refused)).toBe("totp");
      request(client);
      expect(await reauthenticateAction({ method: "totp", code: totpCode(secret) })).toEqual({ ok: true });
      request(client);
      expect(await unenrolTotpAction({ factorId })).toEqual({ ok: true });
      expect(psql(`select count(*) from auth.mfa_factors where id = '${factorId}'`)).toEqual(["0"]);
      expect(events(totpOwner.userId)).toContain("auth.mfa_unenrolled:totp:aal2");
    }, 60_000);

    it("the sign-in record: one auth.sign_in row for the caller and the owner prompt flag; nobody else's rows", async () => {
      const before = events(totpOwner.userId).length;
      request(await signIn(totpOwner.userEmail));
      const recorded = await recordSignInAction();
      expect(recorded).toEqual({ ok: true, promptTotp: true }); // an owner without a factor now
      const after = events(totpOwner.userId);
      expect(after).toHaveLength(before + 1);
      expect(after.at(-1)).toBe("auth.sign_in:password:aal1");
      expect(psql(`select count(*) from ops.auth_events where user_id = '${totpOwner.userId}' and tenant_id = '${totpOwner.tenantId}' and event = 'auth.sign_in'`)).toEqual(["1"]);
    }, 30_000);
  });
});
