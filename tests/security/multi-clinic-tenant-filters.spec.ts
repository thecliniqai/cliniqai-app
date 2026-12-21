/**
 * A member of two clinics acts only in the active one (V2-02 02-06, AR-M2b).
 *
 * RLS on visits, queue tokens, waitlist entries and referrals admits every clinic the user belongs to
 * (`current_user_tenant_ids()`), and the active clinic is the one the user picked (`clinic_active_tenant`). Before
 * 02-06 several services read and changed rows by id with RLS as the only scope, so a user who is a doctor in clinic A
 * and a receptionist in clinic C, acting in A, could check in, confirm, cancel or re-status C's visits, promote C's
 * waitlist entry and acknowledge C's inbound referral with A's role, and got an A queue token pointing at C's visit.
 * Every by-id read and write now filters on the active clinic (`ctx.tenantId`). Since V2-05 05-02b the policies are bound
 * to the active clinic too (the x-clinicos-tenant header the app's client sends, R-42), so the database refuses the
 * same calls on its own; the service filters stay as defence in depth.
 *
 * Each case: refused for C's row, C's row unchanged, no clinic-A row references it; a positive control proves the same
 * call succeeds on A's own row. Local stack, real JWT clients, synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { ServiceContext } from "@/lib/auth/context";
import { checkInVisit, startConsultation } from "@/features/queue/service";
import { cancelVisit, confirmAppointment, markNoShow, rescheduleVisit } from "@/features/visits/scheduling-service";
import { promoteWaitlistEntry } from "@/features/waitlist/service";
import { acknowledgeReferral } from "@/features/referrals/service";
import { getAdminClient } from "../helpers/supabase-admin";
import { signInActingIn } from "../helpers/active-tenant";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { insertReturningId, rowById, type IdTable } from "../helpers/db";
import { listInReferralDirectory } from "../helpers/referral-directory";
import type { Tables, TablesInsert } from "@/types/database";
import { seedSlotIso } from "../helpers/seed-slots";
import { notOnSunday } from "../helpers/front-desk-commands";

const admin = getAdminClient();

function insertRow<T extends IdTable>(table: T, row: TablesInsert<T>): Promise<string> {
  return insertReturningId(admin, table, row);
}

function rowOf<T extends IdTable>(table: T, id: string): Promise<Tables<T>> {
  return rowById(admin, table, id);
}

interface ClinicRows {
  patient: string;
  visit: string;
  waitlist: string;
}

async function seedClinic(owner: SeededTenant, label: string): Promise<ClinicRows> {
  const patient = await insertRow("patients", {
    tenant_id: owner.tenantId,
    full_name: `Synthetic Multi Patient ${label}`,
    phone: `+9198${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
    created_by: owner.userId,
  });
  const newVisit = () =>
    insertRow("visits", {
      tenant_id: owner.tenantId,
      patient_id: patient,
      doctor_id: owner.userId,
      origin_type: "scheduled",
      status: "booked",
      scheduled_at: seedSlotIso(), // 05-08: a slot of its own (no overlapping seeds)
      created_by: owner.userId,
    });
  const visit = await newVisit();
  const waitlist = await insertRow("waitlist_entries", {
    tenant_id: owner.tenantId,
    patient_id: patient,
    doctor_id: owner.userId,
    target_date: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10),
    created_by: owner.userId,
  });
  return { patient, visit, waitlist };
}

describe("AR-M2b: a member of clinics A and C, acting in A, cannot reach C's rows by id", () => {
  let ownerA: SeededTenant;
  let ownerC: SeededTenant;
  let member: SeededTenant;
  let ctxA: ServiceContext;
  let A: ClinicRows;
  let C: ClinicRows;

  /** Clinic-A rows that mention any of C's ids. */
  async function aRowsReferencingC(): Promise<string[]> {
    const cIds = [C.patient, C.visit, C.waitlist, ownerC.tenantId];
    const out: string[] = [];
    // Data tables only: an audit row may record a refused id.
    for (const table of ["queue_tokens", "visits", "waitlist_entries"] as const) {
      const { data, error } = await admin.from(table).select("*").eq("tenant_id", ownerA.tenantId);
      if (error) throw new Error(`read ${table}: ${error.message}`);
      for (const row of data ?? []) if (cIds.some((id) => JSON.stringify(row).includes(id))) out.push(table);
    }
    return out;
  }

  beforeAll(async () => {
    const tag = randomUUID().slice(0, 8);
    ownerA = await seedTenantWithOwner(`Multi Clinic A ${tag}`);
    ownerC = await seedTenantWithOwner(`Multi Clinic C ${tag}`);
    member = await addMemberToTenant(ownerA.tenantId, "doctor");
    const { error } = await admin.from("memberships").insert({ user_id: member.userId, tenant_id: ownerC.tenantId, role: "receptionist" });
    if (error) throw new Error(`second membership failed: ${error.message}`);
    // The context a request in clinic A builds (lib/auth/context.ts): A's tenant and role, the member's JWT client
    // naming clinic A as active (lib/supabase/server.ts sends the clinic cookie as x-clinicos-tenant, R-42).
    ctxA = {
      userId: member.userId,
      tenantId: ownerA.tenantId,
      roles: ["doctor"],
      actorType: "user",
      db: await signInActingIn(member.userEmail, ownerA.tenantId),
    };
    A = await seedClinic(ownerA, "A");
    C = await seedClinic(ownerC, "C");
  }, 60_000);

  it("RLS itself no longer lets the member, acting in A, read C's visit by id (05-02b: policies bound to the active clinic)", async () => {
    // Before 05-02b this read returned C's visit (any membership): the precondition the service filters closed.
    const { data: inA } = await ctxA.db.from("visits").select("id").eq("id", C.visit).maybeSingle();
    expect(inA).toBeNull();
    // Control: acting in C, the same user reads it; with no clinic named (two memberships), nothing.
    const inC = await signInActingIn(member.userEmail, ownerC.tenantId);
    const { data: fromC } = await inC.from("visits").select("id").eq("id", C.visit).maybeSingle();
    expect(fromC).not.toBeNull();
    const { data: none } = await member.client.from("visits").select("id").eq("id", C.visit).maybeSingle();
    expect(none).toBeNull();
  });

  it("checkInVisit: C's visit refused, no A queue token points at it, C's visit unchanged", async () => {
    const before = await rowOf("visits", C.visit);
    expect((await checkInVisit(ctxA, C.visit, "normal", randomUUID())).success).toBe(false);
    expect(await rowOf("visits", C.visit)).toEqual(before);
    const { data: tokens } = await admin.from("queue_tokens").select("id").eq("visit_id", C.visit);
    expect(tokens ?? []).toEqual([]);
    // Control: a walk-in of A (A.visit is booked days ahead, which a check-in refuses since 000100, R-8).
    const walkIn = await insertRow("visits", {
      tenant_id: ownerA.tenantId,
      patient_id: A.patient,
      doctor_id: ownerA.userId,
      origin_type: "walk_in",
      created_by: ownerA.userId,
    });
    expect((await checkInVisit(ctxA, walkIn, "normal", randomUUID())).success).toBe(true);
  });

  it("confirmAppointment, rescheduleVisit, markNoShow, cancelVisit: C's visit refused and unchanged", async () => {
    const before = await rowOf("visits", C.visit);
    expect((await confirmAppointment(ctxA, C.visit, randomUUID())).ok).toBe(false);
    expect((await rescheduleVisit(ctxA, { visit_id: C.visit, new_scheduled_at: new Date(Date.now() + 12 * 86_400_000).toISOString(), is_overbooked: true }, randomUUID())).ok).toBe(false);
    expect((await markNoShow(ctxA, C.visit, randomUUID())).ok).toBe(false);
    expect((await cancelVisit(ctxA, { visit_id: C.visit, reason_code: "other" }, randomUUID())).ok).toBe(false);
    expect(await rowOf("visits", C.visit)).toEqual(before);

    const control = await insertRow("visits", {
      tenant_id: ownerA.tenantId,
      patient_id: A.patient,
      doctor_id: ownerA.userId,
      origin_type: "scheduled",
      status: "booked",
      // Clear of the seeded visits (2-4 days ahead, 05-08: no overlapping seeds) and of the waitlist's target day
      // (3 days ahead): cancelling it below must not auto-promote A's waitlist entry, which a later case promotes.
      scheduled_at: new Date(Date.now() + 8 * 86_400_000).toISOString(),
      created_by: ownerA.userId,
    });
    expect((await confirmAppointment(ctxA, control, randomUUID())).ok).toBe(true);
    expect((await cancelVisit(ctxA, { visit_id: control, reason_code: "other" }, randomUUID())).ok).toBe(true);
  });

  it("startConsultation: C's visit refused and unchanged, no A queue token points at it", async () => {
    const before = await rowOf("visits", C.visit);
    const res = await startConsultation(ctxA, C.visit, randomUUID());
    expect(res).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await rowOf("visits", C.visit)).toEqual(before);
    const { data: tokens } = await admin.from("queue_tokens").select("id").eq("visit_id", C.visit);
    expect(tokens ?? []).toEqual([]);
  });

  it("promoteWaitlistEntry: C's entry refused and unchanged, no A visit for C's patient", async () => {
    const before = await rowOf("waitlist_entries", C.waitlist);
    // CLQ-9 (000196, D1): never on the default schedule's Sunday (a day off refuses even an overbooking).
    const at = notOnSunday(new Date(Date.now() + 6 * 86_400_000).toISOString());
    expect((await promoteWaitlistEntry(ctxA, { entry_id: C.waitlist, scheduled_at: at, is_overbooked: true }, randomUUID())).ok).toBe(false);
    expect(await rowOf("waitlist_entries", C.waitlist)).toEqual(before);
    expect((await promoteWaitlistEntry(ctxA, { entry_id: A.waitlist, scheduled_at: at, is_overbooked: true }, randomUUID())).ok).toBe(true);
  });

  it("acknowledgeReferral: an inbound referral of C is not acknowledged from A", async () => {
    const source = await seedTenantWithOwner(`Multi Clinic S ${randomUUID().slice(0, 8)}`);
    const sourcePatient = await insertRow("patients", {
      tenant_id: source.tenantId,
      full_name: "Synthetic Multi Patient S",
      phone: `+9198${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      created_by: source.userId,
    });
    const referral = (target: string) =>
      insertRow("referrals", {
        tenant_id: source.tenantId,
        patient_id: sourcePatient,
        referral_type: "in_network",
        target_tenant_id: target,
        referring_doctor_id: source.userId,
        referred_to_name: "Synthetic Specialist",
        reason_for_referral: "Synthetic reason",
      });
    // Both targets are listed in the referral directory (05-06: an unlisted target is refused).
    await listInReferralDirectory(ownerC.tenantId);
    await listInReferralDirectory(ownerA.tenantId);
    const toC = await referral(ownerC.tenantId);
    const toA = await referral(ownerA.tenantId);
    expect((await acknowledgeReferral(ctxA, toC)).success).toBe(false);
    expect((await rowOf("referrals", toC)).status).toBe("sent");
    expect((await acknowledgeReferral(ctxA, toA)).success).toBe(true);
  });

  it("no clinic-A row references a clinic-C id", async () => {
    expect(await aRowsReferencingC()).toEqual([]);
  });
});
