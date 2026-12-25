/**
 * An incomplete prescription is never drawn, printed or archived (patient safety): when a read of its content fails, the PDF route answers 503 with a page that
 * offers another try, for the default PDF and for every print variant, and there is no print view; a verified archive is served all the same. A logo or
 * signature image that cannot be downloaded now does not stop a reader and is not archived; one that is not there or is invalid does not block the archive.
 * Real rows, Storage and the signer's own session; one read at a time is made to fail. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";
import { ctxFor } from "../helpers/context";
import { interceptDb, READ_FAILED, type DbResult } from "../helpers/intercept-db";
import { pdfText } from "../helpers/pdf-text";
import { seedClinicalVisit, signVisitAs } from "../helpers/clinical-commands";

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/supabase/server")>()),
  createClient: async () => state.client,
}));

import { GET } from "@/app/api/visits/[id]/prescription-pdf/route";
import { archiveSealedPrescriptionPdf } from "@/features/consultation/service";
import { buildRxContent } from "@/features/prescriptions/pdf/content";
import { readPrintPayload } from "@/features/prescriptions/pdf/print-payload";
import { loadPrescriptionPdfSource } from "@/features/prescriptions/pdf/payload";
import { prescriptionPdfPath, REGENERATED_COPY_NOTICE } from "@/features/prescriptions/pdf/generator";

const admin = getAdminClient();
let clinic: SeededTenant;
let doctor: SeededTenant;
const MEDICINE = "Synthetic Amoxil 500";

beforeAll(async () => {
  clinic = await seedTenantWithOwner("Synthetic Rx Incomplete Clinic");
  doctor = await addMemberToTenant(clinic.tenantId, "doctor");
}, 90_000);
beforeEach(() => void (state.client = doctor.client));

/** A signed visit of the doctor with one medicine and one diagnosis, not archived. */
async function signedVisit(): Promise<string> {
  const v = await seedClinicalVisit(clinic, { doctorId: doctor.userId, prescriptions: 1, diagnosis: true });
  await admin
    .from("prescription_items")
    .insert({ tenant_id: clinic.tenantId, prescription_id: v.prescriptionIds[0], medicine_name: MEDICINE, dosage: "1-0-1", duration: "5 days" })
    .throwOnError();
  await signVisitAs(doctor, v.visitId);
  return v.visitId;
}
const get = async (visitId: string, query = "", accept = "text/html,application/xhtml+xml,*/*;q=0.8") => {
  const res = await GET(new Request(`http://127.0.0.1/api/visits/${visitId}/prescription-pdf${query}`, { headers: { accept } }), { params: Promise.resolve({ id: visitId }) });
  return { status: res.status, type: res.headers.get("content-type") ?? "", retry: res.headers.get("retry-after"), cache: res.headers.get("cache-control"), bytes: Buffer.from(await res.arrayBuffer()) };
};
/** `memberships` is also how the session finds its clinic: only the read of the doctor's printed details fails, or nobody would get as far as the prescription. */
const failing = (table: string) =>
  interceptDb(doctor.client, (t, r) => (t === table && (t !== "memberships" || (r.data !== null && !Array.isArray(r.data) && "medical_council_reg_no" in (r.data as object))) ? READ_FAILED : r));
/** The PDF's words on one line (a long line wraps where the paper ends). */
const words = (bytes: Buffer) => pdfText(bytes).replace(/\s+/g, " ");
const withoutRow = (table: string) => interceptDb(doctor.client, (t, r) => (t === table ? { ...r, data: null, error: null } : r));
const stored = async (visitId: string) => {
  const { data } = await admin.storage.from("prescriptions").download(prescriptionPdfPath(clinic.tenantId, visitId, 1));
  return data ? Buffer.from(await data.arrayBuffer()) : null;
};
const VARIANTS = ["", "?letterhead=preprinted_letterhead", "?paper=A5", "?download=true"];
const CONTENT = ["visits", "prescriptions", "tenants", "patients", "memberships", "consultation_diagnoses", "follow_ups", "prescription_items"];

describe("a read of the content failed", () => {
  it.each(CONTENT)("%s: no PDF in any variant (503 and a page to try again), no print view, nothing archived; the next try is whole", async (table) => {
    const visitId = await signedVisit();
    state.client = failing(table);
    for (const query of VARIANTS) {
      const res = await get(visitId, query);
      expect(res.status, query).toBe(503);
      expect(res.type, query).toContain("text/html");
      expect(res.bytes.includes("%PDF-"), query).toBe(false);
      expect(res).toMatchObject({ retry: "5", cache: "private, no-store" });
      const page = res.bytes.toString();
      expect(page).toContain("could not be read completely");
      expect(page).toMatch(/<a href="">Try again<\/a>/);
      expect(page).not.toContain(visitId);
      expect(page).not.toContain(MEDICINE);
    }
    const script = await get(visitId, "", "*/*");
    expect(script.status).toBe(503);
    expect(script.type).toContain("text/plain");
    expect(await readPrintPayload(visitId)).toBeNull();
    expect(await archiveSealedPrescriptionPdf({ ...ctxFor(doctor), db: failing(table) }, visitId)).toBe("failed");
    expect(await stored(visitId)).toBeNull();

    state.client = doctor.client;
    const whole = await get(visitId);
    expect(whole.status).toBe(200);
    expect(words(whole.bytes)).toContain(MEDICINE);
    expect((await readPrintPayload(visitId))?.medications).toHaveLength(1);
  }, 60_000);

  it.each(["tenants", "patients"])("%s: a row that is not there is not a prescription without it", async (table) => {
    const visitId = await signedVisit();
    state.client = withoutRow(table);
    expect((await get(visitId)).status).toBe(503);
    expect(await readPrintPayload(visitId)).toBeNull();
    expect(await archiveSealedPrescriptionPdf({ ...ctxFor(doctor), db: withoutRow(table) }, visitId)).toBe("failed");
    expect(await stored(visitId)).toBeNull();
  }, 60_000);

  it("a visit that is really not there stays 404", async () => {
    expect((await get(randomUUID())).status).toBe(404);
  });
});

describe("a verified archive", () => {
  it("is served whatever else failed, and only as it is: another letterhead, or an archive that cannot be read, is 503", async () => {
    const visitId = await signedVisit();
    expect(await archiveSealedPrescriptionPdf(ctxFor(doctor), visitId)).toBe("archived");
    const original = (await stored(visitId))!;
    for (const table of ["prescription_items", "patients", "tenants", "consultation_diagnoses"]) {
      state.client = failing(table);
      const res = await get(visitId);
      expect(res.status, table).toBe(200);
      expect(res.bytes.equals(original), table).toBe(true);
      expect((await get(visitId, "?letterhead=preprinted_letterhead")).status, table).toBe(503);
    }
    const down: DbResult = { data: null, error: { statusCode: "500", message: "synthetic" } };
    state.client = interceptDb(doctor.client, (t, r) => (t === "prescription_items" ? READ_FAILED : r), (bucket) => (bucket === "prescriptions" ? down : null));
    expect((await get(visitId)).status).toBe(503);
  }, 60_000);
});

describe("images", () => {
  const DOWN: DbResult = { data: null, error: { statusCode: "500", message: "synthetic" } };
  const GONE: DbResult = { data: null, error: { statusCode: "404", message: "Object not found" } };
  /** The clinic has a logo, and the version was signed with the doctor's image, as far as the reader sees; `logo` / `signature` is what their downloads answer. */
  const imaged = (opts: { logo?: DbResult; signature?: DbResult | "read_failed" }) => {
    const sha = "a".repeat(64);
    return interceptDb(
      doctor.client,
      (table, r) => {
        const row = r.data as Record<string, unknown> | null;
        if (table === "tenants" && opts.logo && row) return { ...r, data: { ...row, logo_path: `${clinic.tenantId}/logo-${randomUUID()}.png`, logo_sha256: sha } };
        if (table === "prescriptions" && opts.signature && row && !Array.isArray(row)) return { ...r, data: { ...row, signature_mode: "image", signature_id: randomUUID() } };
        if (table === "doctor_signatures" && opts.signature) return opts.signature === "read_failed" ? READ_FAILED : { ...r, data: { storage_path: "x/y.png", sha256: sha }, error: null };
        if (table === "doctor_signature_settings") return { ...r, data: { print_signature: true }, error: null };
        return r;
      },
      (bucket) => (bucket === "clinic-logos" ? (opts.logo ?? null) : bucket === "doctor-signatures" && opts.signature !== "read_failed" ? (opts.signature ?? null) : null),
    );
  };

  it("a logo that cannot be downloaded now: the print goes on without it, the PDF is a regenerated copy, nothing is archived", async () => {
    const visitId = await signedVisit();
    const db = imaged({ logo: DOWN });
    expect(await loadPrescriptionPdfSource({ ...ctxFor(doctor), db }, visitId)).toMatchObject({ complete: true, imagesRead: false });
    state.client = db;
    expect((await readPrintPayload(visitId))?.medications).toHaveLength(1);
    const res = await get(visitId);
    expect(res.status).toBe(200);
    expect(words(res.bytes)).toContain(MEDICINE);
    expect(words(res.bytes)).toContain(REGENERATED_COPY_NOTICE);
    expect(await archiveSealedPrescriptionPdf({ ...ctxFor(doctor), db }, visitId)).toBe("failed");
    expect(await stored(visitId)).toBeNull();
  }, 60_000);

  it.each([["download", DOWN], ["row", "read_failed" as const]])(
    "a signature image that cannot be read now (%s): the electronic signature's text and the regenerated notice, a blank pen space in print, nothing archived",
    async (_what, signature) => {
      const visitId = await signedVisit();
      const db = imaged({ signature });
      const source = (await loadPrescriptionPdfSource({ ...ctxFor(doctor), db }, visitId))!;
      expect(source).toMatchObject({ complete: true, imagesRead: false });
      expect(buildRxContent(source.payload).signature).toMatchObject({ kind: "stamp", image: null });
      state.client = db;
      const print = (await readPrintPayload(visitId))!;
      expect(print.print_signature).toBe(true);
      expect(buildRxContent(print, { output: "print" }).signature).toMatchObject({ kind: "blank", image: null });
      const text = words((await get(visitId)).bytes);
      expect(text).toMatch(/Electronically signed by Doctor/i);
      expect(text).toContain(REGENERATED_COPY_NOTICE);
      expect(await archiveSealedPrescriptionPdf({ ...ctxFor(doctor), db }, visitId)).toBe("failed");
      expect(await stored(visitId)).toBeNull();
    },
    60_000,
  );

  it("an image that is not there, or whose bytes are not the recorded ones, is no image: the archive is made", async () => {
    const wrong: DbResult = { data: new Blob([Buffer.from("not the recorded bytes")]), error: null };
    for (const answer of [GONE, wrong]) {
      const visitId = await signedVisit();
      const db = imaged({ logo: answer, signature: answer });
      expect(await loadPrescriptionPdfSource({ ...ctxFor(doctor), db }, visitId)).toMatchObject({ complete: true, imagesRead: true });
      expect(await archiveSealedPrescriptionPdf({ ...ctxFor(doctor), db }, visitId)).toBe("archived");
      expect(await stored(visitId)).not.toBeNull();
    }
  }, 60_000);
});
