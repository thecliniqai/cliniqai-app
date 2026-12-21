/**
 * V2-14 14-03 (lane B5; plan D-9, 09D ruling R-S, AUTH_REDESIGN §3.5 step 3): DB-side session liveness in the sensitive
 * definer commands, against the local stack with real GoTrue sessions. Synthetic data only.
 *
 * The threat: an access token stays valid at PostgREST until it expires (900 s) even after its session was ended
 * ("sign out everywhere", a password change, a removal). The app's sensitive actions ask `session_is_live()` first
 * (tests/auth/sensitive-actions-db.spec.ts), but the same token can call the definer command straight through PostgREST.
 * Plan D-9 puts `session_is_live()` inside the sensitive commands themselves.
 *
 * - Verified today: `public.session_is_live()` answers false for such a token; the two `most-sensitive` commands
 *   (`transfer_ownership`, `request_clinic_deletion`) refuse it with RECENT_AUTH_REQUIRED (their `private.recent_auth_ok`
 *   asks `session_is_live`), while a live session of the same user gets past that check (control).
 * - SEC-14-019 (Open, routed to the lead: needs SQL in B3's migration): every other D-9 command accepts the revoked
 *   session's token (the `sensitive` level of `private.recent_auth_ok` does not ask liveness, and the commands without a
 *   recent-auth step ask nothing). The case below is the acceptance test of the fix; it is skipped until the fix lands.
 */
import { randomUUID } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it } from "vitest";
import type { TestDb } from "../helpers/db";
import { publicEnv } from "@/lib/env";
import { storedApiKeyHash } from "@/features/api-keys/service";
import { psql } from "../helpers/sql";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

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

/** The database's answer to a direct RPC: `<sqlstate>:<message>`, or "ok". */
async function rpcAnswer(client: TestDb, fn: string, args: Record<string, unknown> = {}): Promise<string> {
  const { error } = await (client.rpc as unknown as (f: string, a: Record<string, unknown>) => Promise<{ error: { message?: string; code?: string } | null }>)(
    fn,
    args,
  );
  return error ? `${error.code}:${error.message}` : "ok";
}

/**
 * A session of `email` whose password is fresh (well inside the 600 s recent-auth window) and that was then ended by
 * "sign out everywhere" from a second device. Its access token is still unexpired, so PostgREST accepts it.
 */
async function revokedSession(email: string): Promise<TestDb> {
  const victim = await signIn(email);
  const victimSession = await sessionIdOf(victim);
  const other = await signIn(email);
  const { error } = await other.auth.signOut({ scope: "global" });
  if (error) throw new Error(`global sign-out failed: ${error.status}`);
  expect(psql(`select count(*) from auth.sessions where id = '${victimSession}'`), "the session row is gone").toEqual(["0"]);
  return victim;
}

function keyArgs(tenantId: string): Record<string, unknown> {
  const hex = randomUUID().replace(/-/g, "");
  return {
    p_tenant_id: tenantId,
    p_name: "Synthetic D-9 key",
    p_scopes: ["slots:read"],
    p_key_prefix: `clq_live_${hex.slice(0, 7)}`,
    p_key_hash: storedApiKeyHash(`clq_live_${hex}${hex.slice(0, 16)}`),
    p_last4: hex.slice(-4),
  };
}

describe("14-03 D-9: DB-side session liveness in the sensitive definer commands (local stack)", () => {
  let owner: SeededTenant;
  let nurseMembershipId = "";

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic D9 Liveness ${randomUUID().slice(0, 6)}`);
    const nurse = await addMemberToTenant(owner.tenantId, "nurse");
    nurseMembershipId = psql(`select id from public.memberships where tenant_id = '${owner.tenantId}' and user_id = '${nurse.userId}'`)[0]!;
  }, 60_000);

  it("session_is_live() answers false for the ended session's still-valid token, true for a live one", async () => {
    const revoked = await revokedSession(owner.userEmail);
    expect((await revoked.rpc("session_is_live")).data).toBe(false);
    const live = await signIn(owner.userEmail);
    expect((await live.rpc("session_is_live")).data).toBe(true);
  }, 60_000);

  it("the most-sensitive commands refuse the ended session (RECENT_AUTH_REQUIRED); a live session passes that check", async () => {
    const revoked = await revokedSession(owner.userEmail);
    const transfer = { p_tenant_id: owner.tenantId, p_membership_id: randomUUID(), p_step_down: false, p_client_request_id: randomUUID() };
    expect(await rpcAnswer(revoked, "transfer_ownership", transfer)).toBe("P0001:RECENT_AUTH_REQUIRED");
    expect(await rpcAnswer(revoked, "request_clinic_deletion", { p_confirm: "Synthetic wrong name" })).toBe("P0001:RECENT_AUTH_REQUIRED");

    // Control: the same calls on a live session get past the liveness check and stop at their own validation.
    const live = await signIn(owner.userEmail);
    expect(await rpcAnswer(live, "transfer_ownership", { ...transfer, p_client_request_id: randomUUID() })).toBe("P0002:MEMBER_NOT_FOUND");
    expect(await rpcAnswer(live, "request_clinic_deletion", { p_confirm: "Synthetic wrong name" })).toBe("P0001:DELETION_CONFIRMATION_MISMATCH");
  }, 60_000);

  // SEC-14-019 (Medium): fixed in 000201 section 6 (commit 1600a7ef): private.assert_session_live() / recent_auth_ok refuse
  // an ended session with SESSION_REVOKED. Before the fix each command answered "ok" (the write happened) for a session ended
  // by "sign out everywhere" (fails-without recorded in 14-B5-NOTES.md / 14-B3-NOTES.md).
  it("SEC-14-019: every other D-9 command refuses the ended session's still-valid token and writes nothing", async () => {
    const revoked = await revokedSession(owner.userEmail);
    const t = owner.tenantId;
    const invitationId = psql(
      `insert into public.invitations (tenant_id, role, invited_address, expires_at, created_by) values ('${t}', 'nurse', ` +
        `'d9-revoke-${randomUUID().slice(0, 8)}@example.com', now() + interval '72 hours', '${owner.userId}') returning id`,
    )[0]!;
    const before = psql(`select (select count(*) from public.api_keys where tenant_id = '${t}') || ':' || (select count(*) from public.webhook_subscriptions where tenant_id = '${t}')`);

    const answers = {
      // keys, webhooks (sensitive level of recent auth: no liveness)
      api_key_create: await rpcAnswer(revoked, "api_key_create", keyArgs(t)),
      api_v1_set_enabled: await rpcAnswer(revoked, "api_v1_set_enabled", { p_tenant_id: t, p_enabled: false }),
      webhook_subscription_create: await rpcAnswer(revoked, "webhook_subscription_create", {
        p_tenant_id: t,
        p_endpoint_url: "https://hooks.example.com/synthetic-d9",
        p_event_types: ["patient.created"],
      }),
      set_ai_opt_in: await rpcAnswer(revoked, "set_ai_opt_in", { p_tenant: t, p_enabled: false, p_terms_version: null }),
      // staff (no recent-auth step for a nurse target / invitation)
      invite_staff: await rpcAnswer(revoked, "invite_staff", { p_tenant: t, p_email: `d9-${randomUUID().slice(0, 8)}@example.com`, p_roles: ["nurse"] }),
      revoke_invitation: await rpcAnswer(revoked, "revoke_invitation", { p_invitation_id: invitationId }),
      set_member_roles: await rpcAnswer(revoked, "set_member_roles", {
        p_tenant_id: t,
        p_membership_id: nurseMembershipId,
        p_roles: ["doctor"],
        p_expected_roles: ["nurse"],
        p_client_request_id: randomUUID(),
      }),
      // privacy settings, export
      retention_settings_set: await rpcAnswer(revoked, "retention_settings_set", { p_tenant_id: t, p_clinical_years: 5, p_client_request_id: randomUUID() }),
      request_tenant_export: await rpcAnswer(revoked, "request_tenant_export"),
    };
    for (const [fn, answer] of Object.entries(answers)) expect(answer, fn).not.toBe("ok");
    expect(
      psql(`select (select count(*) from public.api_keys where tenant_id = '${t}') || ':' || (select count(*) from public.webhook_subscriptions where tenant_id = '${t}')`),
      "no key or webhook was written",
    ).toEqual(before);
    expect(psql(`select array_to_string(roles, ',') from public.memberships where id = '${nurseMembershipId}'`)).toEqual(["nurse"]);
  }, 90_000);
});
