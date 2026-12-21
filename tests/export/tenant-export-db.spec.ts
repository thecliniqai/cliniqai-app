/**
 * V2-13c 13C-03 (SUB-06, SUB §6.5; D-6, D-7; T-13C-03) on the local stack:
 *   - request rules: owner only (a doctor and another clinic's owner are refused), one live export, not for an incomplete clinic;
 *   - the job chain (real runner + handler): data.zip (README, manifest, CSV + JSON per export table, the clinic's patients only)
 *     and files-01.zip (the clinic's stored file, byte-identical) land in the private bucket; both pass `unzip -t`; the
 *     manifest hashes match the files; the row is ready with a 30-day expiry and the parts listed;
 *   - RLS: the owner reads the row, another clinic's owner does not; the bucket refuses the owner's own client (no policy);
 *   - download RPC: another clinic's owner learns nothing (not found); the owner gets the object path, one audit row;
 *   - coverage: every excluded table exists and has tenant_id; no exported column is a secret, hash or token.
 * Synthetic data only.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runJobs } from "@/lib/jobs/internal/runner";
import { createTenantExportHandler, EXPORT_BUCKET, TENANT_EXPORT_KIND } from "@/lib/jobs/internal/handlers/tenant-export";
import { getAdminClient } from "../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { psql } from "../helpers/sql";

const WORKER = `export-spec-${process.pid}`;
let a: SeededTenant;
let b: SeededTenant;
let exportId: string;
// A small, well-formed PNG (8 x 4, transparent) for the signature bucket.
const SIGNATURE_BYTES = (() => {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, 8, 0, 0, 0, 4, 8, 6, 0, 0, 0]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.alloc(4 * (1 + 8 * 4)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
})();
const LOGO_NAME = "logo-0a0a0a0a-0000-4000-8000-000000000033.png";
const FILE_BYTES = Buffer.from(`%PDF-1.4\n% synthetic lab report ${Date.now()}\n`.repeat(50));

async function runExportJobs(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await runJobs({
      db: getAdminClient(),
      budgetMs: 60_000,
      batch: 5,
      leaseSeconds: 120,
      perTenant: 5,
      worker: WORKER,
      source: "test",
      kinds: [TENANT_EXPORT_KIND],
      handlers: { [TENANT_EXPORT_KIND]: createTenantExportHandler() as never },
    });
    const pending = psql(`select count(*) from ops.jobs where kind = 'tenant.export' and payload ->> 'export_id' = '${exportId}' and status in ('pending', 'running')`);
    if (pending[0] === "0") return;
  }
  throw new Error("export jobs did not settle");
}

async function downloadPart(name: string): Promise<string> {
  const { data, error } = await getAdminClient().storage.from(EXPORT_BUCKET).download(`${a.tenantId}/${exportId}/${name}`);
  if (error || !data) throw new Error(`download ${name}: ${error?.message}`);
  const dir = mkdtempSync(path.join(os.tmpdir(), "export-spec-"));
  const file = path.join(dir, name);
  writeFileSync(file, Buffer.from(await data.arrayBuffer()));
  return file;
}

beforeAll(async () => {
  a = await seedTenantWithOwner(`Synthetic Export Clinic A ${Date.now()}`);
  b = await seedTenantWithOwner(`Synthetic Export Clinic B ${Date.now()}`);
  for (const [t, n] of [[a, 3], [b, 2]] as const) {
    psql(`insert into public.patients (tenant_id, full_name, phone, created_by)
          select '${t.tenantId}', 'Synthetic Export Patient ' || g, '+91960000' || lpad(g::text, 4, '0'), '${t.userId}' from generate_series(1, ${n}) g`);
  }
  const { error } = await getAdminClient().storage.from("clinic-records").upload(`${a.tenantId}/labs/synthetic-report.pdf`, FILE_BYTES, { contentType: "application/pdf" });
  if (error) throw new Error(error.message);
  // 13C-06a (adv H1): lab reports are stored under `tenants/<tenant>/patients/...`.
  const lab = await getAdminClient().storage.from("clinic-records").upload(`tenants/${a.tenantId}/patients/p1/labs/lab.pdf`, FILE_BYTES, { contentType: "application/pdf" });
  if (lab.error) throw new Error(lab.error.message);
  // CLQ-32 (000212): a doctor's signature image and pending image never leave in the owner's export (D6).
  const sig = await getAdminClient().storage.from("doctor-signatures").upload(`${a.tenantId}/${a.userId}/sig_v1.png`, SIGNATURE_BYTES, { contentType: "image/png" });
  if (sig.error) throw new Error(sig.error.message);
  // CLQ-33 (000213): the clinic's logo is the clinic's own file and leaves in the export.
  const logo = await getAdminClient().storage.from("clinic-logos").upload(`${a.tenantId}/${LOGO_NAME}`, SIGNATURE_BYTES, { contentType: "image/png" });
  if (logo.error) throw new Error(logo.error.message);
  psql(`insert into public.doctor_signature_pending (tenant_id, user_id, png, sha256, width, height, source, version)
        values ('${a.tenantId}', '${a.userId}', '\\x${Buffer.from(SIGNATURE_BYTES).toString("hex")}', repeat('a', 64), 1, 1, 'upload', 2)`);
}, 120_000);

afterAll(async () => {
  psql(`delete from ops.jobs where kind = 'tenant.export' and payload ->> 'export_id' in (select id::text from public.tenant_exports where tenant_id in ('${a.tenantId}', '${b.tenantId}'))`);
  psql(`delete from ops.job_runner_runs where worker = '${WORKER}'`);
  psql(`delete from public.doctor_signature_pending where tenant_id = '${a.tenantId}'`);
  const files = psql(`select bucket_id || '|' || name from storage.objects where name like '${a.tenantId}/%' or name like 'tenants/${a.tenantId}/%'`);
  for (const f of files) {
    const [bucket, name] = f.split("|");
    await getAdminClient().storage.from(bucket!).remove([name!]);
  }
});

describe("tenant export (13C-03)", () => {
  it("only the owner may request; a doctor and an incomplete clinic are refused", async () => {
    const doctor = await addMemberToTenant(a.tenantId, "doctor");
    const refused = await doctor.client.rpc("request_tenant_export");
    expect(refused.error?.message).toBe("OWNER_REQUIRED");
    const { data, error } = await a.client.rpc("request_tenant_export");
    expect(error).toBeNull();
    exportId = data as string;
    const again = await a.client.rpc("request_tenant_export");
    expect(again.error?.message).toBe("EXPORT_IN_PROGRESS");
    expect(psql(`select count(*) from public.audit_logs where tenant_id = '${a.tenantId}' and action = 'tenant.export_requested'`)).toEqual(["1"]);
    const incomplete = await seedTenantWithOwner(`Synthetic Export Incomplete ${Date.now()}`, { subscription: false } as never);
    expect((await incomplete.client.rpc("request_tenant_export")).error?.message).toBe("SUBSCRIPTION_STATE_INVALID");
  }, 120_000);

  it("the job chain writes data.zip and files-01.zip; both are valid ZIPs with matching manifests", async () => {
    await runExportJobs();
    const row = psql(`select status || '|' || jsonb_array_length(parts) || '|' || (expires_at - completed_at)::text from public.tenant_exports where id = '${exportId}'`);
    expect(row).toEqual(["ready|2|30 days"]);

    const data = await downloadPart("data.zip");
    expect(execFileSync("unzip", ["-t", data], { encoding: "utf8" })).toContain("No errors detected");
    const patients = execFileSync("unzip", ["-p", data, "patients.csv"], { encoding: "utf8" }).trim().split("\r\n");
    expect(patients).toHaveLength(4);
    expect(patients.slice(1).every((l) => l.includes("Synthetic Export Patient"))).toBe(true);
    expect(execFileSync("unzip", ["-p", data, "patients.csv"], { encoding: "utf8" })).not.toContain(b.tenantId);
    const manifest = JSON.parse(execFileSync("unzip", ["-p", data, "manifest.json"], { encoding: "utf8" })) as { files: Array<{ file: string; rows?: number; sha256: string }> };
    for (const f of manifest.files) {
      const bytes = execFileSync("unzip", ["-p", data, f.file]);
      expect(createHash("sha256").update(bytes).digest("hex"), f.file).toBe(f.sha256);
    }
    expect(manifest.files.find((f) => f.file === "patients.csv")?.rows).toBe(3);
    expect(execFileSync("unzip", ["-l", data], { encoding: "utf8" })).not.toMatch(/tenant_subscriptions|subscription_events|tenant_exports/);
    expect(execFileSync("unzip", ["-l", data], { encoding: "utf8" })).not.toMatch(/doctor_signature_pending|doctor_signature_captures/);

    const files = await downloadPart("files-01.zip");
    expect(execFileSync("unzip", ["-t", files], { encoding: "utf8" })).toContain("No errors detected");
    expect(execFileSync("unzip", ["-p", files, "files/clinic-records/labs/synthetic-report.pdf"]).equals(FILE_BYTES)).toBe(true);
    expect(execFileSync("unzip", ["-p", files, "files/clinic-records/patients/p1/labs/lab.pdf"]).equals(FILE_BYTES)).toBe(true);
    expect(execFileSync("unzip", ["-l", files], { encoding: "utf8" })).not.toContain("doctor-signatures");
    expect(execFileSync("unzip", ["-p", files, `files/clinic-logos/${LOGO_NAME}`]).equals(SIGNATURE_BYTES)).toBe(true);
    // The clinic profile (13C-06a, iso M-2), without the tombstone marker.
    const clinic = execFileSync("unzip", ["-p", data, "tenants.csv"], { encoding: "utf8" }).split("\r\n");
    expect(clinic[0]).toContain("name");
    expect(clinic[0]).not.toContain("purged_at");
    expect(clinic[1]).toContain(a.tenantName);
    expect(readFileSync(files).length).toBeGreaterThan(0);
  }, 300_000);

  it("RLS and the bucket: the owner reads the row, clinic B does not; nobody's own client reads the bucket", async () => {
    expect((await a.client.from("tenant_exports").select("id").eq("id", exportId)).data).toHaveLength(1);
    expect((await b.client.from("tenant_exports").select("id").eq("id", exportId)).data).toHaveLength(0);
    const own = await a.client.storage.from(EXPORT_BUCKET).download(`${a.tenantId}/${exportId}/data.zip`);
    expect(own.data).toBeNull();
    const signed = await a.client.storage.from(EXPORT_BUCKET).createSignedUrl(`${a.tenantId}/${exportId}/data.zip`, 900);
    expect(signed.data).toBeNull();
    expect(psql(`select count(*) from pg_policies where schemaname = 'storage' and (qual like '%tenant-exports%' or with_check like '%tenant-exports%')`)).toEqual(["0"]);
  });

  it("download RPC: clinic B learns nothing; the owner gets the path and one audit row", async () => {
    expect((await b.client.rpc("tenant_export_download", { p_export: exportId, p_part: "data.zip" })).error?.message).toBe("EXPORT_NOT_FOUND");
    expect((await a.client.rpc("tenant_export_download", { p_export: exportId, p_part: "nope.zip" })).error?.message).toBe("EXPORT_NOT_FOUND");
    const { data, error } = await a.client.rpc("tenant_export_download", { p_export: exportId, p_part: "data.zip" });
    expect(error).toBeNull();
    expect(data).toBe(`${a.tenantId}/${exportId}/data.zip`);
    expect(psql(`select count(*) from public.audit_logs where tenant_id = '${a.tenantId}' and action = 'tenant.export_downloaded'`)).toEqual(["1"]);
  });

  it("coverage: excluded tables exist with tenant_id; no exported column is a secret, hash or token", () => {
    expect(
      psql(`select x from unnest(billing_internal.export_excluded_tables()) x
             where not exists (select 1 from information_schema.columns c where c.table_schema = 'public' and c.table_name = x and c.column_name = 'tenant_id')`),
    ).toEqual([]);
    // Every column that looks like a secret is either excluded or reviewed as clinic data (13C-06a, iso L-1, adv L3).
    expect(
      psql(`select t || '.' || c from billing_internal.export_tables() t, unnest(billing_internal.export_columns(t)) c
             where c ~* '(secret|hash|token|password|signing_key)' and (t || '.' || c) <> all (billing_internal.export_reviewed_columns())`),
    ).toEqual([]);
    expect(psql(`select count(*) from unnest(billing_internal.export_columns('webhook_subscriptions')) c where c in ('signing_secret', 'previous_signing_secret')`)).toEqual(["0"]);
    expect(psql("select count(*) > 20 from billing_internal.export_tables()")).toEqual(["t"]);
  });
});
