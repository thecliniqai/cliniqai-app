/**
 * CLQ-19 (migration 000199, PO D4): the last-admin rule holds under concurrency. Two admins of one clinic each remove their own admin
 * role at the same moment, in two real database sessions. Without the per-clinic member-set lock both would see the other still an
 * admin and both would succeed (no admin left); with it the second waits for the first to commit, re-counts, and is refused LAST_ADMIN.
 * Synthetic data only (seeded clinic, run teardown).
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql, psqlAsync } from "../helpers/sql";

const admin = getAdminClient();
let clinic: SeededTenant;
let admin1: SeededTenant;
let admin2: SeededTenant;

async function membershipId(t: SeededTenant): Promise<string> {
  const { data } = await admin.from("memberships").select("id").eq("tenant_id", t.tenantId).eq("user_id", t.userId).single().throwOnError();
  return (data as { id: string }).id;
}

/** One session: as `who`, in the clinic, remove their own admin role (keep receptionist), then hold the transaction open for `holdSeconds`. */
function selfDemoteSql(who: SeededTenant, member: string, holdSeconds: number): string {
  // V2-14 000201 (D-9): set_member_roles refuses a JWT whose session is not live, so the psql session gets a live auth.sessions row.
  const session = randomUUID();
  const claims = JSON.stringify({ sub: who.userId, role: "authenticated", session_id: session });
  const headers = JSON.stringify({ "x-clinicos-tenant": who.tenantId });
  return [
    "begin;",
    `insert into auth.sessions (id, user_id, created_at, updated_at) values ('${session}', '${who.userId}', now(), now());`,
    `select set_config('request.jwt.claims', '${claims}', true);`,
    `select set_config('request.headers', '${headers}', true);`,
    "set local role authenticated;",
    `select public.set_member_roles('${who.tenantId}', '${member}', '{receptionist}'::text[], '{admin}'::text[], '${randomUUID()}') ->> 'changed';`,
    "reset role;",
    `select pg_sleep(${holdSeconds});`,
    "commit;",
  ].join("\n");
}

beforeAll(async () => {
  clinic = await seedTenantWithOwner("CI CLQ-19 Member Set Lock");
  admin1 = await addMemberToTenant(clinic.tenantId, "admin");
  admin2 = await addMemberToTenant(clinic.tenantId, "admin");
}, 120_000);

describe("set_member_roles: the per-clinic member-set lock", () => {
  it("two admins removing their own admin role at once: one succeeds, the other waits and is refused LAST_ADMIN", async () => {
    const m1 = await membershipId(admin1);
    const m2 = await membershipId(admin2);

    const first = psqlAsync(selfDemoteSql(admin1, m1, 1));
    // Let the first session take the lock before the second starts.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const second = psqlAsync(selfDemoteSql(admin2, m2, 0));
    const [a, b] = await Promise.allSettled([first, second]);

    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
    expect(String(b.status === "rejected" ? (b.reason as Error).message : "")).toContain("LAST_ADMIN");

    const rows = psql(`select m.user_id || ':' || array_to_string(m.roles, ',') from public.memberships m
                        where m.tenant_id = '${clinic.tenantId}' and m.user_id in ('${admin1.userId}', '${admin2.userId}') order by m.user_id`);
    const byUser = Object.fromEntries(rows.map((r) => r.split(":")));
    expect(byUser[admin1.userId]).toBe("receptionist");
    expect(byUser[admin2.userId]).toBe("admin");
  }, 60_000);
});
