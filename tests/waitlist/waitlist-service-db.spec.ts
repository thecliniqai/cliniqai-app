/**
 * features/waitlist/service.ts read and refusal paths (V2-14 close, 14-PLAN D-5, G2 scheduling branch floor): the date list
 * with and without a doctor filter (rows and embedded patient as stored, other clinics and other dates left out), and the
 * refusals before any command runs (input, request id, permission). The commands themselves are proven in
 * waitlist-commands-rpc.spec.ts. Rows are seeded with the service-role client; reads run as the member's own JWT client
 * (RLS applies). Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { WAITLIST_COMMAND_MESSAGES, addToWaitlist, getWaitlistForDate, promoteWaitlistEntry } from "@/features/waitlist/service";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { ctxFor } from "../helpers/context";
import { seedPatient } from "../helpers/front-desk-commands";
import { seedWaitlistEntry, waitlistRow } from "../helpers/scheduling-commands";

let clinic: SeededTenant;
let other: SeededTenant;
let docA: SeededTenant;
let docB: SeededTenant;
let reception: SeededTenant;
let patientId: string;
const day = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
const otherDay = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
const entries: Record<string, string> = {};

beforeAll(async () => {
  clinic = await seedTenantWithOwner("Synthetic Waitlist Service Clinic");
  other = await seedTenantWithOwner("Synthetic Waitlist Other Clinic");
  docA = await addMemberToTenant(clinic.tenantId, "doctor");
  docB = await addMemberToTenant(clinic.tenantId, "doctor");
  reception = await addMemberToTenant(clinic.tenantId, "receptionist");
  patientId = await seedPatient(clinic, { full_name: "Synthetic Waitlist Patient" });
  entries.a = await seedWaitlistEntry(docA, patientId, day, { priority: 1 });
  entries.b = await seedWaitlistEntry(docB, patientId, day, { priority: 5 });
  entries.otherDay = await seedWaitlistEntry(docA, patientId, otherDay);
  entries.done = await seedWaitlistEntry(docA, patientId, day, { status: "cancelled" });
  const otherPatient = await seedPatient(other);
  entries.otherClinic = await seedWaitlistEntry(other, otherPatient, day);
});

describe("getWaitlistForDate", () => {
  it("lists the clinic's waiting entries of the day, highest priority first, with the patient embedded", async () => {
    const out = await getWaitlistForDate(ctxFor(reception), day);
    expect(out.success).toBe(true);
    if (!out.success) return;
    expect(out.entries.map((e) => e.id)).toEqual([entries.b, entries.a]);
    expect(out.entries[0]!.patient).toMatchObject({ id: patientId, full_name: "Synthetic Waitlist Patient" });
    expect(out.entries[0]).not.toHaveProperty("patients");
  });

  it("'all' is no doctor filter; a doctor id keeps only that doctor's entries", async () => {
    const all = await getWaitlistForDate(ctxFor(reception), day, "all");
    expect(all.success && all.entries.map((e) => e.id)).toEqual([entries.b, entries.a]);
    const onlyA = await getWaitlistForDate(ctxFor(reception), day, docA.userId);
    expect(onlyA.success && onlyA.entries.map((e) => e.id)).toEqual([entries.a]);
  });

  it("a day with nothing waiting is an empty list", async () => {
    const out = await getWaitlistForDate(ctxFor(reception), "2031-01-01");
    expect(out).toEqual({ success: true, entries: [] });
  });

  it("a malformed date is a failed read, not a crash", async () => {
    const out = await getWaitlistForDate(ctxFor(reception), "not-a-date");
    expect(out).toEqual({ success: false, error: "Failed to load waitlist entries." });
  });

  it("without appointments:view the read is refused before the query", async () => {
    const out = await getWaitlistForDate(ctxFor({ ...reception, roles: [] }), day);
    expect(out.success).toBe(false);
  });
});

describe("waitlist commands: refusals before the database", () => {
  const validAdd = () => ({ patient_id: patientId, target_date: day });

  it("addToWaitlist: bad input, bad request id and a missing permission are refused and store nothing", async () => {
    const ctx = ctxFor(reception);
    const bad = await addToWaitlist(ctx, { patient_id: patientId, target_date: "12/01/2031" }, randomUUID());
    expect(bad).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED", message: "Target date must be in YYYY-MM-DD format" } });
    const badId = await addToWaitlist(ctx, validAdd(), "not-a-request-id");
    expect(badId).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED", message: WAITLIST_COMMAND_MESSAGES.VALIDATION_FAILED } });
    const forbidden = await addToWaitlist(ctxFor({ ...reception, roles: [] }), validAdd(), randomUUID());
    expect(forbidden).toMatchObject({ ok: false, error: { code: "FORBIDDEN", message: WAITLIST_COMMAND_MESSAGES.FORBIDDEN } });
    const list = await getWaitlistForDate(ctx, day);
    expect(list.success && list.entries.map((e) => e.id)).toEqual([entries.b, entries.a]);
  });

  it("promoteWaitlistEntry: bad input, bad request id and a missing permission leave the entry waiting", async () => {
    const at = new Date(Date.now() + 9 * 86_400_000).toISOString();
    const bad = await promoteWaitlistEntry(ctxFor(reception), { entry_id: "nope", scheduled_at: at }, randomUUID());
    expect(bad).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED", message: "Invalid waitlist entry ID" } });
    const badId = await promoteWaitlistEntry(ctxFor(reception), { entry_id: entries.a!, scheduled_at: at }, "x");
    expect(badId).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    const forbidden = await promoteWaitlistEntry(ctxFor({ ...reception, roles: [] }), { entry_id: entries.a!, scheduled_at: at }, randomUUID());
    expect(forbidden).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect((await waitlistRow(entries.a!)).status).toBe("waiting");
  });
});
