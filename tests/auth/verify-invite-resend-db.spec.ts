/**
 * V2-14 14-03 (lane B5), inherited item 05-07b/05b "invite resend idempotency / throttle". Local stack, the owner's real
 * session behind a mocked `next/headers`; synthetic addresses only.
 *
 * Verified (current behaviour):
 *   - each resend re-issues the link: `token_version` + 1 (the previous link is dead) and exactly one `email.invite` job
 *     per version (the job's dedupe key `invite:<id>:v<n>`), so a retried job never sends twice;
 *   - a double click is two resends: two versions, two emails, only the newest link works (no request idempotency key;
 *     recorded, harmless: the invitee's newest email works);
 *   - resends count against the clinic's invitation budget, 20 per hour (`invite.tenant`; the limiter itself is proved in
 *     tests/security/rate-limit-guard.spec.ts "resendInvite").
 * SEC-14-021 (Low, Open): AUTH_REDESIGN §4.4 also sets "invite resend to 3 per invite"; no per-invitation cap exists, so
 * one invitation can be re-sent up to the whole clinic budget (20 emails an hour to one address). The skipped case is the
 * acceptance test of the fix (routed to the lead).
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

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

import { resendInvite } from "@/features/staff/actions";
import { psql } from "../helpers/sql";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

function asOwner(owner: SeededTenant) {
  state.client = owner.client;
  state.scope = { get: () => null };
  state.jar = new Map();
}

function nurseInvitation(owner: SeededTenant): string {
  return psql(
    `insert into public.invitations (tenant_id, role, invited_address, expires_at, created_by) values ('${owner.tenantId}', 'nurse', ` +
      `'b5-resend-${randomUUID().slice(0, 8)}@example.com', now() + interval '72 hours', '${owner.userId}') returning id`,
  )[0]!;
}

function versionOf(invitationId: string): number {
  return Number(psql(`select token_version from public.invitations where id = '${invitationId}'`)[0]);
}

function inviteJobs(invitationId: string): string[] {
  return psql(`select dedupe_key from ops.jobs where kind = 'email.invite' and dedupe_key like 'invite:${invitationId}:%' order by dedupe_key`);
}

/** The clinic's `invite.tenant` count in the current windows (the bucket key of a tenant policy is the clinic id). */
function clinicInviteCount(tenantId: string): number {
  return Number(
    psql(
      `select coalesce(sum(count), 0) from private.rate_limit_buckets where bucket = 'invite.tenant' ` +
        `and key_hash = private.rate_limit_key_hash('invite.tenant', '${tenantId}')`,
    )[0],
  );
}

describe("14-03 invite resend: re-issue, idempotency and throttle (local stack)", () => {
  let owner: SeededTenant;

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic Invite Resend ${randomUUID().slice(0, 6)}`);
  }, 60_000);

  it("each resend re-issues the link (version + 1) with exactly one email job per version; a double click sends two", async () => {
    const id = nurseInvitation(owner);
    const v0 = versionOf(id);
    asOwner(owner);
    const [a, b] = await Promise.all([resendInvite({ invitationId: id }), resendInvite({ invitationId: id })]);
    expect(a).toMatchObject({ success: true });
    expect(b).toMatchObject({ success: true });
    expect(versionOf(id)).toBe(v0 + 2);
    expect(inviteJobs(id)).toEqual([`invite:${id}:v${v0 + 1}`, `invite:${id}:v${v0 + 2}`]);
  }, 30_000);

  it("a resend counts against the clinic's invitation budget (invite.tenant)", async () => {
    const id = nurseInvitation(owner);
    const before = clinicInviteCount(owner.tenantId);
    asOwner(owner);
    expect(await resendInvite({ invitationId: id })).toMatchObject({ success: true });
    const after = clinicInviteCount(owner.tenantId);
    expect(after).toBe(before + 1);
  }, 30_000);

  // SEC-14-021 (Low): fixed in 000201 (commit 1600a7ef): resend_invitation refuses once token_version > 3 (AUTH_REDESIGN §4.4
  // "invite resend to 3 per invite"). Before the fix the 4th resend within the hour succeeded (see 14-B5-NOTES.md).
  it("SEC-14-021: a 4th resend of the same invitation within the hour is refused and sends nothing", async () => {
    const id = nurseInvitation(owner);
    asOwner(owner);
    for (let i = 0; i < 3; i++) expect(await resendInvite({ invitationId: id })).toMatchObject({ success: true });
    const jobs = inviteJobs(id).length;
    expect(await resendInvite({ invitationId: id })).toMatchObject({ success: false });
    expect(inviteJobs(id)).toHaveLength(jobs);
  }, 30_000);
});
