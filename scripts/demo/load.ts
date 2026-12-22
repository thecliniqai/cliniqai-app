/**
 * CLQ-20: writes a demo plan (`generate.ts`) to a guarded target. It takes clients that `scripts/seed-demo.ts` built
 * after the target guard passed; it never chooses a target itself.
 *
 * Which path each row takes:
 *   - Clinic: the owner creates it with the app's own command (`create_clinic_with_owner`). The profile, the staff
 *     memberships (CLQ-19 `roles`) and the comped subscription are written with the service role, as the local and
 *     staging seeds do (there is no invitation mailbox in a demo).
 *   - Patients: registered by the front desk through `register_patient`; the service role then moves `created_at` back
 *     to the generated registration time.
 *   - History (bulk, in the past, where the commands would stamp "now"): visits are inserted unsigned and `in_consultation`
 *     (no-shows and cancellations in their final state), their notes, diagnoses, prescription, follow-up and queue token
 *     are written with the service role while the visit is still open, so every integrity trigger and constraint runs
 *     on them. Then the doctor signs each one with `sign_consultation` and the front desk bills it with `collect_payment`
 *     (and `record_payment` for a split), the real commands, which seal the record, number the invoice and check the
 *     money. Finally the service role moves the invoice and payment times back to the visit's day.
 *     Known limit: `signed_at` (visit and prescription) and the audit rows of those commands carry the seed time; the
 *     database sets them to now() and refuses any other value, by design.
 *   - Today and the next days: only real commands, as the staff member who would do it (book, confirm, walk in, check
 *     in, vitals, start, draft, prescription, diagnosis, sign, collect, no-show).
 */
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { compDemoClinic } from "../seed/demo-clinic";
import { CLINICS, isDemoEmail, primaryRole, staffEmail, type ClinicSpec, type StaffSpec, type WeeklyHours } from "./clinics";
import { checkPlanInvariants, type ClinicPlan, type ConsultPlan, type HistoryVisit, type LiveVisit, type PatientPlan } from "./generate";

const ACTIVE_TENANT_HEADER = "x-clinicos-tenant";

export interface Target {
  url: string;
  publishableKey: string;
  secretKey: string;
}

export interface DemoLogin {
  clinic: string;
  name: string;
  roles: string[];
  email: string;
  password: string;
}

export interface ClinicResult {
  clinic: string;
  tenantId: string;
  counts: Record<string, number>;
}

type Log = (line: string) => void;

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

export function adminClient(t: Target): SupabaseClient {
  return createClient(t.url, t.secretKey, { auth: { autoRefreshToken: false, persistSession: false } });
}

async function userClient(t: Target, email: string, password: string, tenantId: string | null): Promise<SupabaseClient> {
  const client = createClient(t.url, t.publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: tenantId ? { [ACTIVE_TENANT_HEADER]: tenantId } : {} },
  });
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`sign-in failed for a demo login: ${error.message}`);
  return client;
}

async function pool<T>(items: readonly T[], width: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Postgres codes for a statement the database cancelled and rolled back: statement timeout, lock timeout, deadlock. */
const RETRYABLE = new Set(["57014", "55P03", "40P01"]);
const RPC_ATTEMPTS = 4;
/** Parallel commands per clinic: low enough for the smallest hosted compute (10 timed out on the free demo project). */
const BATCH_WIDTH = 4;

/**
 * An RPC that must succeed; the error names the command and the database's code, never row data.
 * A free-tier demo project (smallest compute) can cancel a command under load. A cancelled statement is rolled back, and
 * every command here carries its own client request id, so the retry sends the same args (the same id) and can never
 * apply a command twice.
 */
async function rpc<T = Record<string, unknown>>(client: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const { data, error } = await client.rpc(fn, args);
    if (!error) return data as T;
    if (!RETRYABLE.has(error.code ?? "") || attempt >= RPC_ATTEMPTS) throw new Error(`${fn} failed: ${error.message}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
  }
}

/** An idempotent direct update (same values every time): a cancelled one is sent again, like rpc(). */
async function retryUpdate(label: string, send: () => PromiseLike<{ error: { code?: string; message: string } | null }>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const { error } = await send();
    if (!error) return;
    if (!RETRYABLE.has(error.code ?? "") || attempt >= RPC_ATTEMPTS) throw new Error(`${label} failed: ${error.message}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
  }
}

async function insertAll(admin: SupabaseClient, table: string, rows: Record<string, unknown>[], size = 500): Promise<void> {
  for (const part of chunks(rows, size)) {
    const { error } = await admin.from(table).insert(part);
    if (error) throw new Error(`inserting ${table} failed: ${error.message}`);
  }
}

function weeklySchedule(hours: WeeklyHours): Record<string, { enabled: boolean; shifts: { start: string; end: string }[] }> {
  return Object.fromEntries(Object.entries(hours).map(([d, shifts]) => [d, { enabled: shifts.length > 0, shifts }]));
}

function workingHours(clinic: ClinicSpec): Record<string, { open: string; close: string; closed?: boolean }> {
  const out: Record<string, { open: string; close: string; closed?: boolean }> = {};
  for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const) {
    const shifts = clinic.staff.flatMap((s) => s.hours?.[day] ?? []);
    if (shifts.length === 0) out[day] = { open: "09:00", close: "13:00", closed: true };
    else out[day] = { open: shifts.map((s) => s.start).sort()[0], close: shifts.map((s) => s.end).sort().reverse()[0] };
  }
  return out;
}

function patientPayload(p: PatientPlan): Record<string, unknown> {
  return {
    full_name: p.fullName,
    phone: p.phone,
    date_of_birth: p.dateOfBirth,
    age: null,
    sex: p.sex,
    address: p.address,
    allergies: p.allergies,
    chronic_conditions: p.chronicConditions,
    emergency_contact: null,
    abha_id: null,
    ai_processing_objected: false,
    appointment_reminders_consent: p.remindersConsent,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Demo tenants: the marker, the wipe, the foreign-tenant check
// ---------------------------------------------------------------------------------------------------------------------

async function listAllUsers(admin: SupabaseClient): Promise<{ id: string; email: string | null }[]> {
  const out: { id: string; email: string | null }[] = [];
  for (let page = 1; ; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`listing users failed: ${error.message}`);
    out.push(...data.users.map((u) => ({ id: u.id, email: u.email ?? null })));
    if (data.users.length < 1000) break;
  }
  return out;
}

/**
 * Demo tenants: clinics whose owner's login is a demo login (`*.demo.example.test`) AND every one of whose members is a
 * demo login. A clinic owned by a demo login that also has any other member (e.g. ownership was transferred into a real
 * clinic) is "mixed": it is never treated as demo, and the wipe refuses to run while one exists.
 * `scope` (tests) limits the search to logins of `<scope>*.demo.example.test` clinics.
 */
export async function findDemoTenants(
  admin: SupabaseClient,
  scope?: string,
): Promise<{ tenantIds: string[]; demoUserIds: string[]; mixedTenantIds: string[]; outsideMemberships: number }> {
  const users = await listAllUsers(admin);
  const demoUsers = users.filter((u) => isDemoEmail(u.email) && (!scope || u.email!.toLowerCase().split("@")[1].startsWith(scope)));
  const demoUserIds = demoUsers.map((u) => u.id);
  const demoSet = new Set(demoUserIds);
  const owned = new Set<string>();
  const memberOf = new Set<string>();
  for (const part of chunks(demoUserIds, 100)) {
    const { data, error } = await admin.from("memberships").select("tenant_id, role").in("user_id", part);
    if (error) throw new Error(`finding demo clinics failed: ${error.message}`);
    for (const r of data ?? []) {
      memberOf.add(r.tenant_id as string);
      if (r.role === "owner") owned.add(r.tenant_id as string);
    }
  }
  const tenantIds: string[] = [];
  const mixedTenantIds: string[] = [];
  for (const id of owned) {
    const { data, error } = await admin.from("memberships").select("user_id").eq("tenant_id", id);
    if (error) throw new Error(`reading a clinic's members failed: ${error.message}`);
    if ((data ?? []).every((m) => demoSet.has(m.user_id as string))) tenantIds.push(id);
    else mixedTenantIds.push(id);
  }
  const outsideMemberships = [...memberOf].filter((t) => !tenantIds.includes(t)).length;
  return { tenantIds, demoUserIds, mixedTenantIds, outsideMemberships };
}

/** Clinics in the target that are NOT demo clinics. A demo database must have none (checked before every demo write). */
export async function foreignTenantCount(admin: SupabaseClient): Promise<number> {
  const { tenantIds } = await findDemoTenants(admin);
  const { count, error } = await admin.from("tenants").select("id", { count: "exact", head: true });
  if (error) throw new Error(`counting clinics failed: ${error.message}`);
  return (count ?? 0) - tenantIds.length;
}

/**
 * Deletes the demo clinics (every tenant table cascades from tenants) and the demo logins; nothing else. Refuses, before
 * deleting anything, when a demo login is a member of any clinic that is not a pure demo clinic.
 */
export async function wipeDemo(admin: SupabaseClient, log: Log, scope?: string): Promise<{ clinics: number; users: number }> {
  const { tenantIds, demoUserIds, mixedTenantIds, outsideMemberships } = await findDemoTenants(admin, scope);
  if (mixedTenantIds.length || outsideMemberships) {
    throw new Error(
      `demo logins belong to ${outsideMemberships} clinic(s) that are not demo clinics (${mixedTenantIds.length} owned by a demo login with other members); nothing was deleted, resolve by hand`,
    );
  }
  for (const id of tenantIds) {
    const { error } = await admin.from("tenants").delete().eq("id", id);
    if (error) throw new Error(`deleting a demo clinic failed: ${error.message}`);
  }
  for (const id of demoUserIds) {
    const { error } = await admin.auth.admin.deleteUser(id);
    if (error) throw new Error(`deleting a demo login failed: ${error.message}`);
  }
  log(`wiped ${tenantIds.length} demo clinic(s) and ${demoUserIds.length} demo login(s)`);
  return { clinics: tenantIds.length, users: demoUserIds.length };
}

/** No demo clinic may have clinic messaging switched on (the seed never sends; nor may the app for these clinics). */
export async function assertMessagingOff(admin: SupabaseClient, tenantIds: string[]): Promise<void> {
  if (!tenantIds.length) return;
  const { data, error } = await admin.from("tenant_messaging_config").select("tenant_id").in("tenant_id", tenantIds).or("whatsapp_enabled.eq.true,sms_enabled.eq.true");
  if (error) throw new Error(`checking clinic messaging failed: ${error.message}`);
  if ((data ?? []).length) throw new Error(`${data!.length} demo clinic(s) have messaging switched on; switch it off before seeding`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Seeding one clinic
// ---------------------------------------------------------------------------------------------------------------------

interface Ctx {
  t: Target;
  admin: SupabaseClient;
  plan: ClinicPlan;
  tenantId: string;
  userIds: Map<string, string>;
  clients: Map<string, SupabaseClient>;
  patientIds: Map<number, string>;
  frontDesk: string;
  triage: string | null;
  log: Log;
}

function staffWithRole(clinic: ClinicSpec, role: string): StaffSpec | undefined {
  return clinic.staff.find((s) => s.roles.includes(role as StaffSpec["roles"][number]));
}

async function createClinicAndStaff(t: Target, admin: SupabaseClient, plan: ClinicPlan, passwords: Map<string, string>, log: Log): Promise<Ctx> {
  const clinic = plan.clinic;
  const userIds = new Map<string, string>();
  for (const s of clinic.staff) {
    const email = staffEmail(clinic, s);
    const { data, error } = await admin.auth.admin.createUser({ email, password: passwords.get(email)!, email_confirm: true, user_metadata: { full_name: s.fullName } });
    if (error || !data.user) throw new Error(`creating a demo login failed: ${error?.message}`);
    userIds.set(s.key, data.user.id);
  }
  const owner = clinic.staff.find((s) => s.roles.includes("owner"))!;
  const ownerEmail = staffEmail(clinic, owner);
  const bootstrap = await userClient(t, ownerEmail, passwords.get(ownerEmail)!, null);
  const tenantId = await rpc<string>(bootstrap, "create_clinic_with_owner", { p_name: clinic.name });

  const { error: tErr } = await admin
    .from("tenants")
    .update({
      address: clinic.address,
      email: `clinic@${clinic.slug}.demo.example.test`,
      phone: "+919000000099",
      specialties: ["general_physician"],
      owner_is_practicing_doctor: owner.consults,
      default_consultation_fee: clinic.consultationFee,
      default_followup_fee: clinic.followUpFee,
      working_hours: workingHours(clinic),
      registration_number: `DEMO-REG-${clinic.slug.toUpperCase()}`,
      timezone: "Asia/Kolkata",
    })
    .eq("id", tenantId);
  if (tErr) throw new Error(`setting the clinic profile failed: ${tErr.message}`);
  await compDemoClinic(admin, tenantId);

  const memberRow = (s: StaffSpec) => ({
    full_name: s.fullName,
    roles: s.roles,
    role: primaryRole(s.roles),
    phone: null,
    qualifications: s.qualifications ?? null,
    medical_council_reg_no: s.regNo ?? null,
    availability_schedule: s.hours ? weeklySchedule(s.hours) : null,
    default_slot_duration_minutes: s.consults ? clinic.slotMinutes : null,
  });
  const { error: oErr } = await admin.from("memberships").update(memberRow(owner)).eq("tenant_id", tenantId).eq("user_id", userIds.get(owner.key)!);
  if (oErr) throw new Error(`updating the owner's membership failed: ${oErr.message}`);
  const others = clinic.staff.filter((s) => s !== owner).map((s) => ({ ...memberRow(s), tenant_id: tenantId, user_id: userIds.get(s.key)!, status: "active" }));
  if (others.length) await insertAll(admin, "memberships", others);

  const clients = new Map<string, SupabaseClient>();
  for (const s of clinic.staff) {
    const email = staffEmail(clinic, s);
    clients.set(s.key, await userClient(t, email, passwords.get(email)!, tenantId));
  }
  const frontDesk = (staffWithRole(clinic, "receptionist") ?? owner).key;
  const triage = staffWithRole(clinic, "nurse")?.key ?? null;
  log(`${clinic.key}: clinic and ${clinic.staff.length} login(s) created`);
  return { t, admin, plan, tenantId, userIds, clients, patientIds: new Map(), frontDesk, triage, log };
}

async function registerPatients(ctx: Ctx): Promise<void> {
  const desk = ctx.clients.get(ctx.frontDesk)!;
  const toRegister = ctx.plan.patients.filter((p) => !p.registersLive);
  await pool(toRegister, BATCH_WIDTH, async (p) => {
    const res = await rpc<{ patient_id: string }>(desk, "register_patient", {
      p_tenant_id: ctx.tenantId,
      p_patient: patientPayload(p),
      p_client_request_id: randomUUID(),
    });
    ctx.patientIds.set(p.key, res.patient_id);
  });
  // Registration times in the past (the command stamps now()).
  await pool(toRegister, BATCH_WIDTH, async (p) => {
    await retryUpdate("back-dating a registration", () =>
      ctx.admin.from("patients").update({ created_at: p.registeredAt }).eq("tenant_id", ctx.tenantId).eq("id", ctx.patientIds.get(p.key)!),
    );
  });
  ctx.log(`${ctx.plan.clinic.key}: ${toRegister.length} patients registered`);
}

function notesRow(ctx: Ctx, visitId: string, c: ConsultPlan, recordedBy: string, recordedAt: string): Record<string, unknown> {
  return {
    tenant_id: ctx.tenantId,
    visit_id: visitId,
    vitals: { ...c.vitals, recorded_by: recordedBy, recorded_at: recordedAt },
    chief_complaints: c.complaints,
    clinical_notes: c.notes,
    advice: c.advice,
    investigations_advised: c.investigations,
    specialty_data: {},
  };
}

async function seedHistory(ctx: Ctx): Promise<void> {
  const { plan, admin, tenantId } = ctx;
  const ids = new Map<string, string>();
  for (const h of plan.history) ids.set(h.key, randomUUID());
  const desk = ctx.userIds.get(ctx.frontDesk)!;
  const doctorId = (h: HistoryVisit) => ctx.userIds.get(h.doctorKey)!;
  const patientId = (h: HistoryVisit) => ctx.patientIds.get(h.patientKey)!;

  await insertAll(
    admin,
    "visits",
    plan.history.map((h) => ({
      id: ids.get(h.key),
      tenant_id: tenantId,
      patient_id: patientId(h),
      doctor_id: doctorId(h),
      created_by: desk,
      created_at: h.createdAt,
      scheduled_at: h.scheduledAt,
      estimated_duration_minutes: h.durationMinutes,
      origin_type: h.origin,
      status: h.status === "completed" ? "in_consultation" : h.status,
      reason_for_visit: h.reason,
      specialty: "general_physician",
    })),
  );
  const done = plan.history.filter((h) => h.status === "completed");
  const triage = ctx.triage ? ctx.userIds.get(ctx.triage)! : null;
  for (const part of chunks(done, 400)) {
    const { error } = await admin
      .from("clinical_notes")
      .upsert(part.map((h) => notesRow(ctx, ids.get(h.key)!, h.consult!, triage ?? doctorId(h), h.calledAt!)), { onConflict: "tenant_id,visit_id" });
    if (error) throw new Error(`writing clinical notes failed: ${error.message}`);
  }
  await insertAll(
    admin,
    "consultation_diagnoses",
    done.map((h) => ({
      tenant_id: tenantId,
      visit_id: ids.get(h.key),
      patient_id: patientId(h),
      diagnosis_name: h.consult!.diagnosis,
      is_custom: true,
      is_chronic: h.consult!.isChronic,
      created_at: h.completedAt,
    })),
  );
  const rxIds = new Map<string, string>();
  for (const h of done) rxIds.set(h.key, randomUUID());
  await insertAll(
    admin,
    "prescriptions",
    done.map((h) => ({
      id: rxIds.get(h.key),
      tenant_id: tenantId,
      visit_id: ids.get(h.key),
      patient_id: patientId(h),
      doctor_id: doctorId(h),
      status: "active",
      version: 1,
      created_at: h.completedAt,
    })),
  );
  await insertAll(
    admin,
    "prescription_items",
    done.flatMap((h) =>
      h.consult!.medicines.map((m, i) => ({ tenant_id: tenantId, prescription_id: rxIds.get(h.key), ...m, sort_order: i, created_at: h.completedAt })),
    ),
    1000,
  );
  await insertAll(
    admin,
    "follow_ups",
    done
      .filter((h) => h.followUp)
      .map((h) => ({
        tenant_id: tenantId,
        visit_id: ids.get(h.key),
        patient_id: patientId(h),
        doctor_id: doctorId(h),
        follow_up_date: h.followUp!.date,
        status: h.followUp!.status,
        notes: h.consult!.diagnosis,
        created_at: h.completedAt,
      })),
  );
  await insertAll(
    admin,
    "queue_tokens",
    plan.history
      .filter((h) => h.tokenNumber)
      .map((h) => ({
        tenant_id: tenantId,
        visit_id: ids.get(h.key),
        date: h.day,
        token_number: h.tokenNumber,
        priority: "normal",
        called_at: h.calledAt,
        completed_at: h.completedAt,
        created_at: h.arrivedAt,
      })),
  );
  ctx.log(`${plan.clinic.key}: ${plan.history.length} history visits written; signing and billing ${done.length}`);

  // Sign (the doctor) and bill (the front desk) through the commands, then put the money on the visit's day.
  await pool(done, BATCH_WIDTH, async (h) => {
    const visitId = ids.get(h.key)!;
    await rpc(ctx.clients.get(h.doctorKey)!, "sign_consultation", { p_tenant_id: tenantId, p_visit_id: visitId, p_client_request_id: randomUUID() });
    const desk = ctx.clients.get(ctx.frontDesk)!;
    const [first, ...rest] = h.bill!.payments;
    const paid = await rpc<{ invoice_id: string }>(desk, "collect_payment", {
      p_tenant_id: tenantId,
      p_visit_id: visitId,
      p_items: h.bill!.items,
      p_amount: first.amount,
      p_method: first.method,
      p_reference: "",
      p_notes: "",
      p_discount: h.bill!.discount,
      p_tax: 0,
      p_client_request_id: randomUUID(),
    });
    for (const p of rest) {
      await rpc(desk, "record_payment", {
        p_tenant_id: tenantId,
        p_invoice_id: paid.invoice_id,
        p_amount: p.amount,
        p_method: p.method,
        p_reference: "",
        p_command_id: randomUUID(),
      });
    }
    const at = h.completedAt!;
    const later = new Date(Date.parse(at) + 3 * 60_000).toISOString();
    for (const [table, patch, col] of [
      ["invoices", { created_at: at, updated_at: later }, "id"],
      ["invoice_items", { created_at: at }, "invoice_id"],
      ["payments", { recorded_at: later }, "invoice_id"],
    ] as const) {
      await retryUpdate(`back-dating ${table}`, () => ctx.admin.from(table).update(patch).eq("tenant_id", tenantId).eq(col, paid.invoice_id));
    }
  });
  ctx.log(`${plan.clinic.key}: history signed and billed`);
}

// ---------------------------------------------------------------------------------------------------------------------
// The live window: real commands only
// ---------------------------------------------------------------------------------------------------------------------

async function draftVersion(ctx: Ctx, visitId: string): Promise<number> {
  const { data, error } = await ctx.admin.from("clinical_notes").select("draft_version").eq("tenant_id", ctx.tenantId).eq("visit_id", visitId).single();
  if (error || !data) throw new Error(`reading a draft version failed: ${error?.message}`);
  return data.draft_version as number;
}

async function runLiveVisit(ctx: Ctx, v: LiveVisit, now: Date): Promise<void> {
  const { tenantId } = ctx;
  const desk = ctx.clients.get(ctx.frontDesk)!;
  const doctor = ctx.clients.get(v.doctorKey)!;
  const p = ctx.plan.patients[v.patientKey];
  const known = ctx.patientIds.get(v.patientKey);
  const patientArgs = known ? { p_patient_id: known, p_new_patient: null } : { p_patient_id: null, p_new_patient: patientPayload(p) };

  let visitId: string;
  if (v.origin === "walk_in") {
    const res = await rpc<{ visit_id: string; patient_id: string }>(desk, "enqueue_walk_in", {
      p_tenant_id: tenantId, ...patientArgs, p_doctor_id: ctx.userIds.get(v.doctorKey), p_priority: "normal",
      p_duration_minutes: v.durationMinutes, p_reason: v.reason, p_client_request_id: randomUUID(),
    });
    visitId = res.visit_id;
    ctx.patientIds.set(v.patientKey, res.patient_id);
  } else {
    const res = await rpc<{ visit_id: string; patient_id: string }>(desk, "register_and_book", {
      p_tenant_id: tenantId, ...patientArgs, p_doctor_id: ctx.userIds.get(v.doctorKey), p_scheduled_at: v.scheduledAt,
      p_duration_minutes: v.durationMinutes, p_overbook: false, p_reason: v.reason, p_client_request_id: randomUUID(),
    });
    visitId = res.visit_id;
    ctx.patientIds.set(v.patientKey, res.patient_id);
    if (v.stage === "confirmed") {
      await rpc(desk, "confirm_appointment", { p_tenant_id: tenantId, p_visit_id: visitId, p_client_request_id: randomUUID() });
    }
    if (v.stage === "booked" && v.noShowIfPast && Date.parse(v.scheduledAt!) <= now.getTime()) {
      await rpc(desk, "mark_no_show", { p_tenant_id: tenantId, p_visit_id: visitId, p_client_request_id: randomUUID() });
      return;
    }
    if (v.stage === "booked" || v.stage === "confirmed") return;
    await rpc(desk, "check_in_visit", { p_tenant_id: tenantId, p_visit_id: visitId, p_priority: "normal", p_client_request_id: randomUUID() });
  }
  const c = v.consult!;
  // Triage records the vitals where the clinic has a nurse; otherwise the doctor writes them in the consultation.
  const vitals = Object.fromEntries(Object.entries(c.vitals));
  if (ctx.triage) {
    await rpc(ctx.clients.get(ctx.triage)!, "record_vitals", { p_tenant_id: tenantId, p_visit_id: visitId, p_vitals: vitals });
  }
  if (v.stage === "waiting") return;

  await rpc(doctor, "start_consultation", { p_tenant_id: tenantId, p_visit_id: visitId, p_client_request_id: randomUUID() });
  const patch: Record<string, unknown> = {
    chief_complaints: c.complaints,
    clinical_notes: c.notes,
    advice: c.advice,
    investigations_advised: c.investigations,
    specialty: "general_physician",
  };
  if (!ctx.triage) patch.vitals = vitals;
  if (c.followUpDate) patch.follow_up = { follow_up_date: c.followUpDate, notes: c.diagnosis };
  await rpc(doctor, "save_consultation_draft", {
    p_tenant_id: tenantId, p_visit_id: visitId, p_patch: patch, p_expected_version: await draftVersion(ctx, visitId), p_client_request_id: randomUUID(),
  });
  await rpc(doctor, "change_prescription", {
    p_tenant_id: tenantId, p_visit_id: visitId, p_changes: { add: c.medicines.map((m) => ({ ...m, special_instructions: null })) }, p_client_request_id: randomUUID(),
  });
  const { error: dxErr } = await doctor.from("consultation_diagnoses").insert({
    tenant_id: tenantId, visit_id: visitId, patient_id: ctx.patientIds.get(v.patientKey), diagnosis_name: c.diagnosis, is_custom: true, is_chronic: c.isChronic,
  });
  if (dxErr) throw new Error(`recording a diagnosis failed: ${dxErr.message}`);
  if (v.stage === "with_doctor") return;

  await rpc(doctor, "sign_consultation", { p_tenant_id: tenantId, p_visit_id: visitId, p_client_request_id: randomUUID() });
  if (v.stage === "to_bill_unbilled" || !v.bill) return;
  await rpc(desk, "collect_payment", {
    p_tenant_id: tenantId, p_visit_id: visitId, p_items: v.bill.items, p_amount: v.bill.payments[0].amount, p_method: v.bill.payments[0].method,
    p_reference: "", p_notes: "", p_discount: v.bill.discount, p_tax: 0, p_client_request_id: randomUUID(),
  });
}

async function seedLive(ctx: Ctx, now: Date): Promise<void> {
  // One at a time, in the plan's order (day, doctor, slot): the front desk issues queue tokens and books slots one after
  // another, and parallel walk-ins of one clinic day can deadlock on the token counter.
  for (const v of ctx.plan.live) await runLiveVisit(ctx, v, now);
  ctx.log(`${ctx.plan.clinic.key}: ${ctx.plan.live.length} visits today and in the next days`);
}

async function countRows(ctx: Ctx): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of ["patients", "visits", "clinical_notes", "consultation_diagnoses", "prescriptions", "prescription_items", "follow_ups", "queue_tokens", "invoices", "payments"]) {
    const { count, error } = await ctx.admin.from(table).select("*", { count: "exact", head: true }).eq("tenant_id", ctx.tenantId);
    if (error) throw new Error(`counting ${table} failed: ${error.message}`);
    counts[table] = count ?? 0;
  }
  return counts;
}

export async function seedDemo(
  t: Target,
  plans: ClinicPlan[],
  passwords: Map<string, string>,
  now: Date,
  log: Log,
): Promise<ClinicResult[]> {
  for (const plan of plans) {
    const problems = checkPlanInvariants(plan);
    if (problems.length) throw new Error(`the generated plan for ${plan.clinic.key} breaks its invariants: ${problems.slice(0, 5).join("; ")}`);
  }
  const admin = adminClient(t);
  const results: ClinicResult[] = [];
  for (const plan of plans) {
    const ctx = await createClinicAndStaff(t, admin, plan, passwords, log);
    await registerPatients(ctx);
    await seedHistory(ctx);
    await seedLive(ctx, now);
    results.push({ clinic: plan.clinic.key, tenantId: ctx.tenantId, counts: await countRows(ctx) });
  }
  await assertMessagingOff(admin, results.map((r) => r.tenantId));
  return results;
}

/** Every demo login of every clinic (the credentials file lists these). */
export function demoLogins(passwords: Map<string, string>, clinics: readonly ClinicSpec[] = CLINICS): DemoLogin[] {
  return clinics.flatMap((c) =>
    c.staff.map((s) => ({ clinic: c.name, name: s.fullName, roles: s.roles, email: staffEmail(c, s), password: passwords.get(staffEmail(c, s)) ?? "" })),
  );
}

