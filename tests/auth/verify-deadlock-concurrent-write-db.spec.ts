/**
 * V2-14 14-03 (lane B5), inherited item 07 triage T-2: a PostgreSQL deadlock (SQLSTATE 40P01) inside a real command
 * surfaces to the caller as CONFLICT / CONCURRENT_WRITE end to end (the database → PostgREST → the command wrapper →
 * `mapDbError` → the service result), with a fixed text and no driver message. Local stack, the doctor's own JWT client.
 * Synthetic data only.
 *
 * The deadlock is forced, not hoped for (the pattern of tests/scheduling/slot-deadlock-retry.spec.ts). The draft save
 * (`save_consultation_draft`, "sign-off vs draft save" in T-2) locks the visit (FOR NO KEY UPDATE) and then its notes row
 * (FOR UPDATE). A superuser "holder" locks the notes row first and waits, inside its open transaction, until a backend is
 * blocked on it: the draft save under test (R), which by then holds the visit. The holder then locks the visit, which waits
 * on R: a cycle. The holder raises its own `deadlock_timeout` (SET LOCAL) so only R's check (1 s) can find the cycle, so R
 * is the victim; the holder's lock is then granted and it commits (asserted: a holder failure fails the test).
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CONCURRENT_WRITE } from "@/lib/db/errors";
import { psql, psqlAsync } from "../helpers/sql";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { ctxFor } from "../helpers/context";
import { draftVersionOf, saveDraftAs } from "../helpers/consult-draft";

describe("14-03 T-2: 40P01 → CONCURRENT_WRITE end to end (local stack)", () => {
  const admin = getAdminClient();
  let owner: SeededTenant;
  let visitId = "";

  beforeAll(async () => {
    owner = await seedTenantWithOwner(`Synthetic Deadlock T2 ${randomUUID().slice(0, 6)}`);
    const { data: patient, error: pErr } = await admin
      .from("patients")
      .insert({ tenant_id: owner.tenantId, full_name: "Synthetic Deadlock T2 Patient", phone: "+919000008812", created_by: owner.userId })
      .select("id")
      .single();
    if (pErr || !patient) throw new Error(`patient seed failed: ${pErr?.code}`);
    const { data: visit, error: vErr } = await admin
      .from("visits")
      .insert({
        tenant_id: owner.tenantId,
        patient_id: patient.id,
        doctor_id: owner.userId,
        origin_type: "walk_in",
        status: "in_consultation",
        created_by: owner.userId,
      })
      .select("id")
      .single();
    if (vErr || !visit) throw new Error(`visit seed failed: ${vErr?.code}`);
    visitId = visit.id;
    // A first save: the notes row exists and the command works for this caller (control).
    const first = await saveDraftAs(ctxFor(owner), visitId, { clinical_notes: "Synthetic first note." });
    expect(first).toMatchObject({ success: true });
  }, 60_000);

  it("a draft save that PostgreSQL aborts as the deadlock victim answers CONFLICT / CONCURRENT_WRITE, writes nothing, and a retry succeeds", async () => {
    const versionBefore = await draftVersionOf(visitId);
    const tag = `b5_t2_holder_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const holder = psqlAsync(
      [
        `set application_name = '${tag}'`,
        "begin",
        "set local deadlock_timeout = '30s'",
        `select 1 from public.clinical_notes where visit_id = '${visitId}' for update`,
        `do $$ declare n int := 0; begin loop perform pg_sleep(0.02); n := n + 1; ` +
          `exit when exists (select 1 from pg_locks w where w.locktype = 'transactionid' and not w.granted ` +
          `and w.transactionid = pg_current_xact_id()::xid); ` +
          `if n > 1500 then raise exception 'B5_T2_NO_WAITER'; end if; end loop; end $$`,
        `select 1 from public.visits where id = '${visitId}' for update`,
        "commit",
      ].join("; "),
    );
    await vi.waitFor(
      () => {
        const [n] = psql(`select count(*) from pg_stat_activity where application_name = '${tag}' and wait_event = 'PgSleep'`);
        if (n !== "1") throw new Error("holder not ready");
      },
      { timeout: 20_000, interval: 50 },
    );

    const result = await saveDraftAs(ctxFor(owner), visitId, { clinical_notes: "Synthetic racing note." }, { expectedVersion: versionBefore });
    // The holder must survive: R was the victim (a rejection here fails the test with the deadlock).
    await holder;

    expect(result).toMatchObject({ success: false, code: "CONFLICT", reason: CONCURRENT_WRITE });
    const text = (result as { error: string }).error;
    expect(text).not.toMatch(/deadlock|40P01|process \d+/i);
    expect(await draftVersionOf(visitId), "the aborted save wrote nothing").toBe(versionBefore);

    // Retrying is safe (the reason's contract): the same save now succeeds.
    const retry = await saveDraftAs(ctxFor(owner), visitId, { clinical_notes: "Synthetic racing note." }, { expectedVersion: versionBefore });
    expect(retry).toMatchObject({ success: true });
  }, 60_000);
});
