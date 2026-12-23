/**
 * CLQ-37 (migration 000215) against the local stack: a clinic owner who is the clinic's practising doctor
 * (tenants.owner_is_practicing_doctor) keeps their own signature exactly as a doctor does, with real sessions:
 *   - owner + setting ON: stage, the write-once upload at the reserved version, activate (fresh password session), read their own
 *     signature, pending and print setting; "Sign on my phone" works and the phone page sees the token; remove;
 *   - owner + setting OFF: every command refuses SIGNATURE_DOCTOR_ONLY, the storage INSERT is refused, and a token issued while the
 *     setting was on answers not_found on the phone page;
 *   - admin only: refused (commands and storage);
 *   - doctor: unchanged (stage, upload, activate);
 *   - no member touches another member's rows: the practising owner reads none of the doctor's rows and cannot write into the
 *     doctor's folder or activate the doctor's path;
 *   - the app's rule (`isSignatureDoctor`, used by the profile card and every signature action) gives the same answers.
 * Synthetic data only.
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { createClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it } from "vitest";
import { publicEnv } from "@/lib/env";
import { isSignatureDoctor } from "@/features/signatures/eligibility";
import { ctxFor, mockCtx } from "../helpers/context";
import type { TestDb } from "../helpers/db";
import { psql } from "../helpers/sql";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";

const BUCKET = "doctor-signatures";

function crc32(bytes: Buffer): number {
  let c = ~0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A small valid greyscale PNG (w x h, one dark stroke per row so each image differs by `seed`). */
function png(w: number, h: number, seed: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const raw = Buffer.alloc((w + 1) * h, 255);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0; // filter: none
    raw[y * (w + 1) + 1 + ((y + seed) % w)] = 0;
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function anonClient(): TestDb {
  return createClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as TestDb;
}

const setPractising = (tenantId: string, on: boolean | null) =>
  psql(`update public.tenants set owner_is_practicing_doctor = ${on === null ? "null" : on} where id = '${tenantId}'`);

const activeRows = (tenantId: string, userId: string) =>
  psql(`select version || '|' || source from public.doctor_signatures where tenant_id = '${tenantId}' and user_id = '${userId}' and retired_at is null`);

/** Stage, upload at the reserved path, activate: the full own-signature flow on the member's session. */
async function fullFlow(member: SeededTenant, seed: number) {
  const bytes = png(40, 12, seed);
  const staged = await member.client.rpc("stage_doctor_signature", { p_png: bytes.toString("base64"), p_source: "upload" });
  expect(staged.error, "stage").toBeNull();
  const { version, sha256 } = staged.data as { version: number; sha256: string };
  expect(sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  const path = `${member.tenantId}/${member.userId}/sig_v${version}.png`;
  const upload = await member.client.storage.from(BUCKET).upload(path, bytes, { contentType: "image/png", upsert: false });
  expect(upload.error, "write-once upload at the reserved version").toBeNull();
  const activated = await member.client.rpc("activate_doctor_signature", { p_storage_path: path, p_sha256: sha256 });
  expect(activated.error, "activate").toBeNull();
  return { path, version, bytes };
}

let owner: SeededTenant;
let doctor: SeededTenant;
let admin: SeededTenant;

beforeAll(async () => {
  owner = await seedTenantWithOwner("Synthetic CLQ-37 Owner Doctor Clinic");
  doctor = await addMemberToTenant(owner.tenantId, "doctor");
  admin = await addMemberToTenant(owner.tenantId, "admin");
}, 60_000);

describe("CLQ-37: the practising owner keeps their own signature", () => {
  it("owner + setting ON: stage, upload, activate, read own rows, print setting, phone code, remove", async () => {
    setPractising(owner.tenantId, true);
    const { path, version } = await fullFlow(owner, 1);
    expect(activeRows(owner.tenantId, owner.userId)).toEqual([`${version}|upload`]);
    expect(psql(`select count(*) from public.audit_logs where actor_id = '${owner.userId}' and action = 'doctor_signature.activated' and actor_role = 'owner'`)).toEqual([
      "1",
    ]);

    // Their own rows and object under RLS.
    const own = await owner.client.from("doctor_signatures").select("user_id, storage_path").is("retired_at", null);
    expect(own.error).toBeNull();
    expect(own.data).toEqual([{ user_id: owner.userId, storage_path: path }]);
    const download = await owner.client.storage.from(BUCKET).download(path);
    expect(download.error).toBeNull();

    const print = await owner.client.rpc("set_doctor_signature_print", { p_enabled: true });
    expect(print.error).toBeNull();
    const settings = await owner.client.from("doctor_signature_settings").select("print_signature");
    expect(settings.data).toEqual([{ print_signature: true }]);

    const capture = await owner.client.rpc("start_signature_capture");
    expect(capture.error).toBeNull();
    const token = (capture.data as { token: string }).token;
    const info = await anonClient().rpc("signature_capture_info", { p_token: token });
    expect((info.data as { status: string }).status, "the phone page sees the owner's token").toBe("ok");

    const removed = await owner.client.rpc("remove_doctor_signature");
    expect(removed.error).toBeNull();
    expect((removed.data as { removed: boolean }).removed).toBe(true);
    expect(activeRows(owner.tenantId, owner.userId)).toEqual([]);
  });

  it("owner + setting NULL counts as on (the directory's coalesce)", async () => {
    setPractising(owner.tenantId, null);
    try {
      const bytes = png(20, 8, 2);
      const staged = await owner.client.rpc("stage_doctor_signature", { p_png: bytes.toString("base64"), p_source: "draw" });
      expect(staged.error).toBeNull();
      const { version } = staged.data as { version: number };
      const upload = await owner.client.storage
        .from(BUCKET)
        .upload(`${owner.tenantId}/${owner.userId}/sig_v${version}.png`, bytes, { contentType: "image/png", upsert: false });
      expect(upload.error, "the storage INSERT policy admits the owner when the setting is NULL").toBeNull();
      const capture = await owner.client.rpc("start_signature_capture");
      expect(capture.error).toBeNull();
      const info = await anonClient().rpc("signature_capture_info", { p_token: (capture.data as { token: string }).token });
      expect((info.data as { status: string }).status).toBe("ok");
      expect(await isSignatureDoctor(ctxFor(owner))).toBe(true);
    } finally {
      setPractising(owner.tenantId, true);
    }
  });

  it("owner + setting OFF: every command, the upload and an earlier phone code are refused", async () => {
    setPractising(owner.tenantId, true);
    const staged = await owner.client.rpc("stage_doctor_signature", { p_png: png(30, 10, 3).toString("base64"), p_source: "upload" });
    expect(staged.error).toBeNull();
    const { version, sha256 } = staged.data as { version: number; sha256: string };
    const capture = await owner.client.rpc("start_signature_capture");
    expect(capture.error).toBeNull();
    const token = (capture.data as { token: string }).token;

    setPractising(owner.tenantId, false);
    try {
      for (const [fn, args] of [
        ["stage_doctor_signature", { p_png: png(30, 10, 4).toString("base64"), p_source: "upload" }],
        ["start_signature_capture", {}],
        ["set_doctor_signature_print", { p_enabled: false }],
        ["remove_doctor_signature", {}],
        ["activate_doctor_signature", { p_storage_path: `${owner.tenantId}/${owner.userId}/sig_v${version}.png`, p_sha256: sha256 }],
      ] as const) {
        const res = await owner.client.rpc(fn as never, args as never);
        expect((res.error as { message?: string } | null)?.message, fn).toBe("SIGNATURE_DOCTOR_ONLY");
      }
      const upload = await owner.client.storage
        .from(BUCKET)
        .upload(`${owner.tenantId}/${owner.userId}/sig_v${version}.png`, png(30, 10, 3), { contentType: "image/png", upsert: false });
      expect(upload.error, "the storage INSERT policy refuses a non-practising owner").not.toBeNull();
      expect(psql(`select count(*) from storage.objects where bucket_id = '${BUCKET}' and name = '${owner.tenantId}/${owner.userId}/sig_v${version}.png'`)).toEqual([
        "0",
      ]);
      const info = await anonClient().rpc("signature_capture_info", { p_token: token });
      expect((info.data as { status: string }).status, "the phone page no longer offers the token").toBe("not_found");
      const submit = await anonClient().rpc("submit_signature_capture", { p_token: token, p_png: png(30, 10, 5).toString("base64") });
      expect((submit.data as { status: string }).status).toBe("not_found");
      expect(await isSignatureDoctor(ctxFor(owner))).toBe(false);
    } finally {
      setPractising(owner.tenantId, true);
    }
  });

  it("admin only: refused by every command and by storage; the app rule says no", async () => {
    setPractising(owner.tenantId, true);
    const staged = await admin.client.rpc("stage_doctor_signature", { p_png: png(20, 8, 6).toString("base64"), p_source: "upload" });
    expect(staged.error?.message).toBe("SIGNATURE_DOCTOR_ONLY");
    const capture = await admin.client.rpc("start_signature_capture");
    expect(capture.error?.message).toBe("SIGNATURE_DOCTOR_ONLY");
    const print = await admin.client.rpc("set_doctor_signature_print", { p_enabled: true });
    expect(print.error?.message).toBe("SIGNATURE_DOCTOR_ONLY");
    // A pending row at the reserved version (planted: no admin command can stage one), so only the role term can refuse the upload.
    const bytes = png(20, 8, 6);
    psql(
      `insert into public.doctor_signature_pending (tenant_id, user_id, png, sha256, width, height, source, version) values ` +
        `('${admin.tenantId}', '${admin.userId}', decode('${bytes.toString("hex")}', 'hex'), '${createHash("sha256").update(bytes).digest("hex")}', 20, 8, 'upload', 1)`,
    );
    const upload = await admin.client.storage
      .from(BUCKET)
      .upload(`${admin.tenantId}/${admin.userId}/sig_v1.png`, bytes, { contentType: "image/png", upsert: false });
    expect(upload.error, "the storage INSERT policy refuses the admin role").not.toBeNull();
    expect(psql(`select count(*) from storage.objects where bucket_id = '${BUCKET}' and name = '${admin.tenantId}/${admin.userId}/sig_v1.png'`)).toEqual(["0"]);
    expect(await isSignatureDoctor(ctxFor(admin))).toBe(false);
  });

  it("doctor: unchanged (stage, upload, activate) whatever the owner setting", async () => {
    setPractising(owner.tenantId, false);
    try {
      const { version } = await fullFlow(doctor, 7);
      expect(activeRows(doctor.tenantId, doctor.userId)).toEqual([`${version}|upload`]);
      expect(await isSignatureDoctor(ctxFor(doctor))).toBe(true);
    } finally {
      setPractising(owner.tenantId, true);
    }
  });

  it("the practising owner reads none of the doctor's rows and cannot write or activate in the doctor's folder", async () => {
    setPractising(owner.tenantId, true);
    // The doctor has an active signature (previous case) and a new pending one.
    const staged = await doctor.client.rpc("stage_doctor_signature", { p_png: png(30, 10, 8).toString("base64"), p_source: "upload" });
    expect(staged.error).toBeNull();
    const { version, sha256 } = staged.data as { version: number; sha256: string };
    const doctorPath = `${doctor.tenantId}/${doctor.userId}/sig_v${version}.png`;
    // The owner has a pending image of their own, so a policy that forgot the user would admit them.
    expect((await owner.client.rpc("stage_doctor_signature", { p_png: png(30, 10, 9).toString("base64"), p_source: "upload" })).error).toBeNull();

    for (const table of ["doctor_signatures", "doctor_signature_pending", "doctor_signature_settings"] as const) {
      const res = await owner.client.from(table).select("user_id").eq("user_id", doctor.userId);
      expect(res.data ?? [], `${table}: the owner reads no doctor row`).toEqual([]);
    }
    const [activePath] = psql(`select storage_path from public.doctor_signatures where user_id = '${doctor.userId}' and retired_at is null`);
    const download = await owner.client.storage.from(BUCKET).download(activePath!);
    expect(download.data, "the owner cannot read the doctor's image").toBeNull();

    const upload = await owner.client.storage.from(BUCKET).upload(doctorPath, png(30, 10, 8), { contentType: "image/png", upsert: false });
    expect(upload.error, "no write into the doctor's folder").not.toBeNull();
    const activate = await owner.client.rpc("activate_doctor_signature", { p_storage_path: doctorPath, p_sha256: sha256 });
    expect(activate.error?.message, "activation acts only for the caller").toMatch(/^SIGNATURE_(PENDING_CHANGED|OBJECT_INVALID)$/);
    expect(psql(`select count(*) from public.doctor_signature_pending where user_id = '${doctor.userId}' and sha256 = '${sha256}'`)).toEqual(["1"]);
    expect(psql(`select count(*) from storage.objects where bucket_id = '${BUCKET}' and name = '${doctorPath}'`)).toEqual(["0"]);
  });
});

describe("CLQ-37: isSignatureDoctor fails closed", () => {
  const failing = {
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: { message: "boom", code: "XX000" } }) }) }) }),
  };
  const missing = { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) };
  it("an owner whose clinic flag cannot be read is not offered a signature", async () => {
    expect(await isSignatureDoctor(mockCtx(failing, { role: "owner" }))).toBe(false);
    expect(await isSignatureDoctor(mockCtx(missing, { role: "owner" }))).toBe(false);
  });
  it("a doctor is decided without any read; a receptionist is refused without any read", async () => {
    const never = {
      from: () => {
        throw new Error("no read expected");
      },
    };
    expect(await isSignatureDoctor(mockCtx(never, { role: "doctor" }))).toBe(true);
    expect(await isSignatureDoctor(mockCtx(never, { role: "receptionist" }))).toBe(false);
  });
});
