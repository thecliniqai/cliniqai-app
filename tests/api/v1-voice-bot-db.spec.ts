/**
 * V2-12A 12A-05 (P1-37, D-9..D-13): the voice-bot API v1 through its route handlers, against the local stack, every
 * request and answer validated against the generated OpenAPI document (lib/api/openapi/openapi.json).
 *   - tracer: GET /slots with an appointments key answers slots from the RPC; the same kind of key without
 *     patients:lookup gets 403 SCOPE_DENIED on /patients/lookup;
 *   - the switch (404, empty), a malformed or unknown key (401), the list, book (Idempotency-Key required, replay,
 *     mismatch), reschedule (ROW_CHANGED) and cancel, the lookup DTO (D-12);
 *   - one key's limit holds across two instances (two clients, 2 x 70 parallel calls at 120 a minute: exactly 120).
 * The fails-without of the High "clinical access by an appointments key" is recorded in 12A-05-NOTES.md (pgTAP and this
 * file's lookup case). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { GET as getSlots } from "@/app/api/v1/slots/route";
import { GET as listAppointments, POST as bookAppointment } from "@/app/api/v1/appointments/route";
import { PATCH as patchAppointment } from "@/app/api/v1/appointments/[id]/route";
import { POST as lookupPatients } from "@/app/api/v1/patients/lookup/route";
import { createApiKey } from "@/features/api-keys/service";
import type { ServiceContext } from "@/lib/auth/context";
import { publicEnv } from "@/lib/env";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql } from "../helpers/sql";
import { awaitWindowRoom } from "../helpers/rate-limit";
import { expectSpecResponse, requestSchema, schemaErrors } from "../helpers/openapi-validate";

let owner: SeededTenant;
let doctorId: string;
let patientId: string;
let voiceKey: string;
let slotsOnlyKey: string;

const BASE = "http://localhost/api/v1";

function istDate(daysAhead: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + daysAhead * 86_400_000));
}
const DAY = istDate(8);
const at = (hm: string) => `${DAY}T${hm}:00+05:30`;
const utc = (hm: string) => new Date(at(hm)).toISOString().replace(".000Z", "Z");

function req(path: string, init: { method?: string; key?: string | null; body?: unknown; idem?: string } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.key !== null) headers.authorization = `Bearer ${init.key ?? voiceKey}`;
  if (init.idem) headers["idempotency-key"] = init.idem;
  return new Request(`${BASE}${path}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

function ownerCtx(): ServiceContext {
  return { userId: owner.userId, tenantId: owner.tenantId, roles: ["owner"], actorType: "user", db: owner.client };
}

async function newKey(scopes: string[]): Promise<string> {
  const res = await createApiKey(ownerCtx(), `Synthetic key ${randomUUID().slice(0, 6)}`, scopes);
  if (!res.success || !res.key) throw new Error(`createApiKey failed: ${res.error}`);
  return res.key.rawKey;
}

beforeAll(async () => {
  vi.stubEnv("API_V1_ENABLED", "true");
  // 12A-06a (M-1): the platform switch in the database (off by default; set per environment as the runbook does). Left on: other
  // files of the lane may run API calls in parallel, and none expects it off (review_fixes_12a.test.sql covers off, in a rollback).
  psql("update public.platform_settings set api_v1_enabled = true where id");
  owner = await seedTenantWithOwner("Voice Bot API v1");
  const doctor = await addMemberToTenant(owner.tenantId, "doctor");
  doctorId = doctor.userId;
  const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const schedule = JSON.stringify(Object.fromEntries(days.map((d) => [d, { enabled: true, shifts: [{ start: "09:00", end: "17:00" }] }])));
  psql(`update public.memberships set availability_schedule = '${schedule}'::jsonb where user_id = '${doctorId}' and tenant_id = '${owner.tenantId}'`);
  const { data: patient, error } = await getAdminClient()
    .from("patients")
    .insert({ tenant_id: owner.tenantId, full_name: "Synthetic Meera Iyer", phone: "+919000016401", date_of_birth: "1987-03-09", created_by: owner.userId })
    .select("id")
    .single();
  if (error || !patient) throw new Error("patient seed failed");
  patientId = patient.id;
  const { error: switchErr } = await owner.client.rpc("api_v1_set_enabled", { p_tenant_id: owner.tenantId, p_enabled: true });
  if (switchErr) throw new Error("switch failed");
  voiceKey = await newKey(["slots:read", "appointments:read", "appointments:write", "patients:lookup"]);
  slotsOnlyKey = await newKey(["slots:read"]);
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
});

describe("tracer", () => {
  it("GET /slots with an appointments key answers the doctor's free slots from the RPC", async () => {
    const res = await getSlots(req(`/slots?from=${DAY}&doctor_id=${doctorId}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = (await expectSpecResponse(res, "/api/v1/slots", "get")) as { data: { slots: { doctor_id: string; start_at: string }[] } };
    expect(body.data.slots.length).toBeGreaterThan(0);
    expect(body.data.slots.every((s) => s.doctor_id === doctorId)).toBe(true);
    expect(body.data.slots.map((s) => s.start_at)).toContain(utc("10:00"));
  });

  it("a key without patients:lookup gets 403 SCOPE_DENIED on /patients/lookup (no patient row)", async () => {
    const res = await lookupPatients(req("/patients/lookup", { method: "POST", key: slotsOnlyKey, body: { mobile: "9000016401" } }));
    expect(res.status).toBe(403);
    expect(await expectSpecResponse(res, "/api/v1/patients/lookup", "post")).toEqual({
      error: { code: "SCOPE_DENIED", message: "This API key may not use this resource." },
    });
  });
});

describe("authentication and the switch", () => {
  it("API_V1_ENABLED off: a plain 404 with no body", async () => {
    vi.stubEnv("API_V1_ENABLED", "false");
    try {
      const res = await getSlots(req(`/slots?from=${DAY}`));
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
    } finally {
      vi.stubEnv("API_V1_ENABLED", "true");
    }
  });

  it("12A-06a M-1: with the platform switch in the database off, a valid key gets the plain 404 (empty body)", async () => {
    psql("update public.platform_settings set api_v1_enabled = false where id");
    try {
      const res = await getSlots(req(`/slots?from=${DAY}`));
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
    } finally {
      psql("update public.platform_settings set api_v1_enabled = true where id");
    }
    expect((await getSlots(req(`/slots?from=${DAY}`))).status).toBe(200);
  });

  it("12A-06a H-1: the stored key_hash is not readable by the clinic manager and is not a usable key", async () => {
    const { error } = await owner.client.from("api_keys").select("key_hash").limit(1);
    expect(error?.code).toBe("42501");
    const [stored] = psql(`select key_hash from public.api_keys where tenant_id = '${owner.tenantId}' and revoked_at is null limit 1`);
    const anon = createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
    const { data } = await anon.rpc("api_v1_slots", { p_key_hash: stored, p_doctor_id: doctorId, p_from: DAY, p_to: DAY });
    expect((data as { code?: string }).code).toBe("INVALID_KEY");
  });

  it("a missing, malformed or unknown key: 401 INVALID_KEY", async () => {
    for (const key of [null, "not-a-key", `clq_live_${randomBytes(24).toString("hex")}`]) {
      const res = await getSlots(req(`/slots?from=${DAY}`, { key }));
      expect(res.status).toBe(401);
      expect(((await expectSpecResponse(res, "/api/v1/slots", "get")) as { error: { code: string } }).error.code).toBe("INVALID_KEY");
    }
  });

  it("a query outside the contract: 422 VALIDATION_FAILED before the database", async () => {
    const res = await getSlots(req("/slots?from=tomorrow"));
    expect(res.status).toBe(422);
    await expectSpecResponse(res, "/api/v1/slots", "get");
  });
});

describe("appointments", () => {
  let appointmentId = "";

  it("POST without an Idempotency-Key: 422", async () => {
    const res = await bookAppointment(req("/appointments", { method: "POST", body: { doctor_id: doctorId, scheduled_at: at("10:00"), patient_id: patientId } }));
    expect(res.status).toBe(422);
    await expectSpecResponse(res, "/api/v1/appointments", "post");
  });

  it("books into a free slot (201), and the same Idempotency-Key and body replay the stored answer", async () => {
    const body = { doctor_id: doctorId, scheduled_at: at("10:00"), duration_minutes: 15, patient_id: patientId };
    expect(schemaErrors(requestSchema("/api/v1/appointments", "post"), body)).toEqual([]);
    const idem = `book-${randomUUID()}`;
    const first = await bookAppointment(req("/appointments", { method: "POST", body, idem }));
    expect(first.status).toBe(201);
    const booked = (await expectSpecResponse(first, "/api/v1/appointments", "post")) as { data: { id: string; status: string; scheduled_at: string; version: number } };
    expect(booked.data).toMatchObject({ status: "booked", scheduled_at: utc("10:00"), version: 0, patient_created: false });
    appointmentId = booked.data.id;

    const replay = await bookAppointment(req("/appointments", { method: "POST", body, idem }));
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(((await expectSpecResponse(replay, "/api/v1/appointments", "post")) as { data: { id: string } }).data.id).toBe(appointmentId);

    const mismatch = await bookAppointment(req("/appointments", { method: "POST", body: { ...body, scheduled_at: at("11:00") }, idem }));
    expect(mismatch.status).toBe(422);
    expect(((await expectSpecResponse(mismatch, "/api/v1/appointments", "post")) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_MISMATCH");

    const { count } = await getAdminClient().from("visits").select("id", { count: "exact", head: true }).eq("patient_id", patientId);
    expect(count).toBe(1);
  });

  it("the taken slot: 409 SLOT_TAKEN", async () => {
    const res = await bookAppointment(
      req("/appointments", { method: "POST", idem: randomUUID(), body: { doctor_id: doctorId, scheduled_at: at("10:00"), patient_id: patientId } }),
    );
    expect(res.status).toBe(409);
    expect(((await expectSpecResponse(res, "/api/v1/appointments", "post")) as { error: { code: string } }).error.code).toBe("SLOT_TAKEN");
  });

  it("GET /appointments lists it with its version, and nothing else", async () => {
    const res = await listAppointments(req(`/appointments?from=${DAY}&patient_id=${patientId}`));
    expect(res.status).toBe(200);
    const body = (await expectSpecResponse(res, "/api/v1/appointments", "get")) as { data: { appointments: object[] } };
    expect(body.data.appointments).toEqual([
      { id: appointmentId, patient_id: patientId, doctor_id: doctorId, scheduled_at: utc("10:00"), duration_minutes: 15, status: "booked", version: 0 },
    ]);
  });

  it("PATCH with a stale version: 409 ROW_CHANGED; with the current one: rescheduled", async () => {
    const path = "/api/v1/appointments/{id}";
    const ctx = { params: Promise.resolve({ id: appointmentId }) };
    const stale = await patchAppointment(req(`/appointments/${appointmentId}`, { method: "PATCH", idem: randomUUID(), body: { scheduled_at: at("12:00"), expected_version: 7 } }), ctx);
    expect(stale.status).toBe(409);
    expect(((await expectSpecResponse(stale, path, "patch")) as { error: { code: string } }).error.code).toBe("ROW_CHANGED");

    const moved = await patchAppointment(
      req(`/appointments/${appointmentId}`, { method: "PATCH", idem: randomUUID(), body: { scheduled_at: at("12:00"), expected_version: 0 } }),
      { params: Promise.resolve({ id: appointmentId }) },
    );
    expect(moved.status).toBe(200);
    expect(((await expectSpecResponse(moved, path, "patch")) as { data: object }).data).toMatchObject({ scheduled_at: utc("12:00"), version: 1, status: "booked" });
  });

  it("PATCH status cancelled cancels it; another clinic's id answers 404", async () => {
    const path = "/api/v1/appointments/{id}";
    const cancelled = await patchAppointment(
      req(`/appointments/${appointmentId}`, { method: "PATCH", idem: randomUUID(), body: { status: "cancelled", expected_version: 1 } }),
      { params: Promise.resolve({ id: appointmentId }) },
    );
    expect(cancelled.status).toBe(200);
    expect(((await expectSpecResponse(cancelled, path, "patch")) as { data: { status: string } }).data.status).toBe("cancelled");

    const foreign = randomUUID();
    const res = await patchAppointment(
      req(`/appointments/${foreign}`, { method: "PATCH", idem: randomUUID(), body: { status: "cancelled", expected_version: 0 } }),
      { params: Promise.resolve({ id: foreign }) },
    );
    expect(res.status).toBe(404);
    await expectSpecResponse(res, path, "patch");
  });
});

describe("CLQ-9: the API stays strict (no override, no 500)", () => {
  it("a day off (an all-day block) and a time outside the hours answer 409 SLOT_UNAVAILABLE and book nothing", async () => {
    const offDay = istDate(9);
    const { error } = await getAdminClient().from("schedule_blocks").insert({
      tenant_id: owner.tenantId,
      doctor_id: doctorId,
      start_time: new Date(`${offDay}T00:00:00+05:30`).toISOString(),
      end_time: new Date(new Date(`${offDay}T00:00:00+05:30`).getTime() + 86_400_000).toISOString(),
      all_day: true,
      created_by: owner.userId,
    });
    expect(error).toBeNull();
    for (const scheduled_at of [`${offDay}T10:00:00+05:30`, at("18:00")]) {
      const res = await bookAppointment(req("/appointments", { method: "POST", idem: randomUUID(), body: { doctor_id: doctorId, scheduled_at, patient_id: patientId } }));
      expect(res.status, scheduled_at).toBe(409);
      expect(((await expectSpecResponse(res, "/api/v1/appointments", "post")) as { error: { code: string } }).error.code, scheduled_at).toBe("SLOT_UNAVAILABLE");
    }
    const { count } = await getAdminClient()
      .from("visits")
      .select("id", { count: "exact", head: true })
      .eq("doctor_id", doctorId)
      .in("scheduled_at", [new Date(`${offDay}T10:00:00+05:30`).toISOString(), new Date(at("18:00")).toISOString()]);
    expect(count).toBe(0);
  });
});

describe("patient lookup (D-12)", () => {
  it("answers id, first name, last initial and year of birth only", async () => {
    const res = await lookupPatients(req("/patients/lookup", { method: "POST", body: { mobile: "+91 90000 16401" } }));
    expect(res.status).toBe(200);
    const body = await expectSpecResponse(res, "/api/v1/patients/lookup", "post");
    expect(body).toEqual({ data: { patients: [{ id: patientId, first_name: "Synthetic", last_initial: "I", birth_year: 1987 }] } });
    expect(JSON.stringify(body)).not.toMatch(/Meera|Iyer|9000016401/);
  });
});

describe("rate limit per key across two instances", () => {
  it("2 x 70 parallel calls of one key at 120 a minute: exactly 120 answered, 20 RATE_LIMITED", async () => {
    const key = await newKey(["slots:read"]);
    const hash = createHash("sha256").update(key).digest("hex");
    const instance = () => createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
    const [a, b] = [instance(), instance()];
    const call = (c: ReturnType<typeof instance>) =>
      c.rpc("api_v1_slots", { p_key_hash: hash, p_doctor_id: doctorId, p_from: DAY, p_to: DAY }).then(({ data, error }) => {
        if (error) throw new Error("api_v1_slots failed");
        return data as { ok: boolean; code?: string };
      });
    await awaitWindowRoom(60, 20);
    const answers = await Promise.all([...Array.from({ length: 70 }, () => call(a)), ...Array.from({ length: 70 }, () => call(b))]);
    expect(answers.filter((x) => x.ok)).toHaveLength(120);
    expect(answers.filter((x) => !x.ok && x.code === "RATE_LIMITED")).toHaveLength(20);
    const [row] = psql(`select request_count || ':' || error_count from public.api_key_usage_daily where api_key_id = (select id from public.api_keys where key_hash = encode(sha256(convert_to('${hash}', 'UTF8')), 'hex'))`);
    expect(row).toBe("140:20");
    // The route answers the limited key with 429, the fixed body and Retry-After.
    const limited = await getSlots(req(`/slots?from=${DAY}`, { key }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(((await expectSpecResponse(limited, "/api/v1/slots", "get")) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
  }, 90_000);
});
