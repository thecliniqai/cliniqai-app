/**
 * Job kind `tenant.export` (V2-13c 13C-03; SUB-06, SUB §6.5; decisions D-6, D-7). One whole-clinic data export runs as a chain of
 * resumable steps, one job per step (each step enqueues the next through `tenant_export_system('step')`, dedupe key
 * `tenant.export:<export>:<step>`), so no single run holds a large clinic in memory or past the function limit:
 *
 *   - `data` steps: every export table (information_schema, minus the excluded list; columns minus secrets) as `<table>.csv` and
 *     `<table>.json` and a manifest.json (row counts, SHA-256 per file) into `data.zip` (with the README) and, when the tables do not
 *     fit one step's time, `data-NN.zip` parts; each written to a temp file, then streamed to the private `tenant-exports` bucket at `<tenant>/<export>/data.zip`;
 *   - steps 1..n `files`: the clinic's stored files ({@link FILE_BATCH} per step; 100, not the plan's 200: the 13C-03 spike measured
 *     ~220 MB RSS growth for 200 x 1 MB, too close to the 256 MB budget) into `files-NN.zip` (with its own manifest);
 *   - the last step marks the export ready (expires in 30 days). The owner downloads through app/api/billing/export/[id] only.
 *
 * Idempotent: a step re-run after a crash rewrites the same part (`upsert`); `start` refuses a row that is no longer running.
 * Tenant-less job (a locked clinic's jobs are cancelled at claim, R-27; an expired or archived clinic must still export). Nothing
 * of the clinic's data is logged: errors carry a code only.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { errorTag, log } from "@/lib/log";
import { csvRow } from "@/lib/export/csv";
import { ZipWriter, type ZipEntryResult } from "@/lib/export/zip";
import type { HandlerResult, JobContext, JobHandler } from "../types";

export const TENANT_EXPORT_KIND = "tenant.export";
export const EXPORT_BUCKET = "tenant-exports";
export const FILE_BATCH = 100;
const PAGE = 1000;
/** A data step starts no new table after this long (one table always fits; the spike measured ~7 s for 15,000 rows twice). */
const DATA_STEP_MS = 25_000;
const MAX_MS = 50_000;

type Db = JobContext["db"];
type Part = { name: string; bytes: number; sha256: string };
type Progress = { phase?: "data" | "files"; table_index?: number; data_part?: number; file_offset?: number; part?: number; step?: number };

const START = z.object({
  proceed: z.boolean(),
  tenant_id: z.string().uuid().optional(),
  progress: z.record(z.string(), z.unknown()).optional(),
  parts: z.array(z.object({ name: z.string(), bytes: z.number(), sha256: z.string() })).optional(),
  tables: z.array(z.string()).optional(),
});

async function call(db: Db, action: string, exportId: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const { data, error } = await db.rpc("tenant_export_system", { p_action: action, p_export: exportId, p_args: args as never });
  if (error) throw new Error(`export_${action}:${errorTag(error)}`);
  return data;
}

async function* tablePages(db: Db, exportId: string, table: string): AsyncGenerator<{ columns: string[]; rows: Record<string, unknown>[] }> {
  for (let offset = 0; ; offset += PAGE) {
    const page = (await call(db, "page", exportId, { table, offset, limit: PAGE })) as { columns: string[]; rows: Record<string, unknown>[] };
    yield page;
    if (page.rows.length < PAGE) return;
  }
}

/** Writes a ZIP into a temp file; answers the file path, its size and SHA-256. */
async function zipToTempFile(build: (zip: ZipWriter) => Promise<void>): Promise<{ file: string; bytes: number; sha256: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clinic-export-"));
  const file = path.join(dir, "part.zip");
  const out = createWriteStream(file);
  const hash = createHash("sha256");
  let bytes = 0;
  const zip = new ZipWriter(async (chunk) => {
    hash.update(chunk);
    bytes += chunk.byteLength;
    if (!out.write(chunk)) await new Promise<void>((resolve) => out.once("drain", () => resolve()));
  });
  try {
    await build(zip);
    await zip.finish();
  } finally {
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  }
  return { file, bytes, sha256: hash.digest("hex") };
}

/** Streams the temp file to Storage (13C-03 spike: a whole-part buffer grew RSS by ~850 MB for a 200 MB part). */
async function upload(db: Db, objectPath: string, file: string): Promise<void> {
  const { error } = await db.storage
    .from(EXPORT_BUCKET)
    .upload(objectPath, createReadStream(file), { contentType: "application/zip", upsert: true, duplex: "half" });
  await fs.rm(path.dirname(file), { recursive: true, force: true });
  if (error) throw new Error(`export_upload:${errorTag(error)}`);
}

const README = (tables: string[]) =>
  [
    "# Clinic data export",
    "",
    "This archive holds your clinic's records as exported from CliniQ. One CSV and one JSON file per kind of record",
    "(UTF-8; CSV fields that start with = + - @ are prefixed with ' so spreadsheets do not run them as formulas).",
    "Stored files (prescription PDFs, lab documents, letters) are in the files-NN.zip parts, under files/<bucket>/.",
    "manifest.json lists every file of this part with its row count and SHA-256.",
    "",
    "You are responsible for retaining medical records as required by law.",
    "",
    "Files:",
    ...tables.map((t) => `- ${t}.csv, ${t}.json`),
    "",
  ].join("\n");

/**
 * One data part: tables from `from` on, until {@link DATA_STEP_MS} has passed (always at least one table), into `data.zip` (the
 * first part, with the README) or `data-NN.zip`. Answers the part and the index of the next table.
 */
async function dataStep(db: Db, exportId: string, tenantId: string, tables: string[], from: number, partNo: number): Promise<{ part: Part; next: number }> {
  const started = Date.now();
  let next = from;
  const name = partNo === 1 ? "data.zip" : `data-${String(partNo).padStart(2, "0")}.zip`;
  const manifest: Array<{ file: string; rows?: number; bytes: number; sha256: string }> = [];
  const add = (r: ZipEntryResult, rows?: number) => manifest.push({ file: r.name, ...(rows === undefined ? {} : { rows }), bytes: r.size, sha256: r.sha256 });
  const built = await zipToTempFile(async (zip) => {
    if (partNo === 1) add(await zip.addEntry("README.md", README(tables)));
    for (; next < tables.length && (next === from || Date.now() - started < DATA_STEP_MS); next += 1) {
      const table = tables[next]!;
      let rows = 0;
      const csv = async function* () {
        let header = true;
        for await (const page of tablePages(db, exportId, table)) {
          if (header) {
            yield csvRow(page.columns);
            header = false;
          }
          for (const row of page.rows) {
            rows += 1;
            yield csvRow(page.columns.map((c) => row[c]));
          }
        }
      };
      add(await zip.addEntry(`${table}.csv`, csv()), rows);
      const json = async function* () {
        yield "[";
        let first = true;
        for await (const page of tablePages(db, exportId, table)) {
          for (const row of page.rows) {
            yield `${first ? "" : ","}\n${JSON.stringify(row)}`;
            first = false;
          }
        }
        yield "\n]\n";
      };
      add(await zip.addEntry(`${table}.json`, json()), rows);
    }
    await zip.addEntry("manifest.json", JSON.stringify({ export_id: exportId, tenant_id: tenantId, part: name, files: manifest }, null, 2));
  });
  await upload(db, `${tenantId}/${exportId}/${name}`, built.file);
  return { part: { name, bytes: built.bytes, sha256: built.sha256 }, next };
}

async function filesStep(db: Db, exportId: string, tenantId: string, offset: number, part: number): Promise<Part | null> {
  const { files } = (await call(db, "files", exportId, { offset, limit: FILE_BATCH })) as { files: Array<{ bucket: string; name: string }> };
  if (files.length === 0) return null;
  const manifest: Array<{ file: string; bytes: number; sha256: string }> = [];
  const name = `files-${String(part).padStart(2, "0")}.zip`;
  const built = await zipToTempFile(async (zip) => {
    for (const f of files) {
      const { data, error } = await db.storage.from(f.bucket).download(f.name);
      if (error || !data) throw new Error(`export_file_download:${errorTag(error)}`);
      // clinic-records keeps `tenants/<tenant>/...` as well as `<tenant>/...` (13C-06a, adv H1).
      const relative = f.name.startsWith(`tenants/${tenantId}/`) ? f.name.slice(`tenants/${tenantId}/`.length) : f.name.slice(tenantId.length + 1);
      const r = await zip.addEntry(`files/${f.bucket}/${relative}`, new Uint8Array(await data.arrayBuffer()), { store: true });
      manifest.push({ file: r.name, bytes: r.size, sha256: r.sha256 });
    }
    await zip.addEntry("manifest.json", JSON.stringify({ export_id: exportId, part: name, files: manifest }, null, 2));
  });
  await upload(db, `${tenantId}/${exportId}/${name}`, built.file);
  return { name, bytes: built.bytes, sha256: built.sha256 };
}

export function createTenantExportHandler(): JobHandler<{ export_id: string }> {
  return {
    schema: z.object({ export_id: z.string().uuid() }).strict(),
    maxDurationMs: MAX_MS,
    async run(job, payload, ctx): Promise<HandlerResult> {
      const exportId = payload.export_id;
      try {
        const start = START.parse(await call(ctx.db, "start", exportId));
        if (!start.proceed || !start.tenant_id) return { outcome: "done" };
        const progress = (start.progress ?? {}) as Progress;
        const parts = start.parts ?? [];
        const bytes = () => parts.reduce((n, p) => n + p.bytes, 0);
        if (progress.phase === undefined || progress.phase === "data") {
          const tables = start.tables ?? [];
          const dataPart = progress.data_part ?? 1;
          const { part, next: nextTable } = await dataStep(ctx.db, exportId, start.tenant_id, tables, progress.table_index ?? 0, dataPart);
          const next = [...parts.filter((p) => p.name !== part.name), part];
          const after: Progress =
            nextTable < tables.length ? { phase: "data", table_index: nextTable, data_part: dataPart + 1 } : { phase: "files", file_offset: 0, part: 1 };
          await call(ctx.db, "step", exportId, { progress: after, parts: next, bytes: next.reduce((n, p) => n + p.bytes, 0) });
          return { outcome: "done" };
        }
        const offset = progress.file_offset ?? 0;
        const partNo = progress.part ?? 1;
        const filePart = await filesStep(ctx.db, exportId, start.tenant_id, offset, partNo);
        if (!filePart) {
          await call(ctx.db, "complete", exportId, { parts, bytes: bytes() });
          return { outcome: "done" };
        }
        const next = [...parts.filter((p) => p.name !== filePart.name), filePart];
        await call(ctx.db, "step", exportId, {
          progress: { phase: "files", file_offset: offset + FILE_BATCH, part: partNo + 1 },
          parts: next,
          bytes: next.reduce((n, p) => n + p.bytes, 0),
        });
        return { outcome: "done" };
      } catch (err) {
        const code = (err instanceof Error && /^export_[a-z_]+:/.test(err.message) ? err.message : `export_failed:${errorTag(err)}`).slice(0, 64);
        log.warn({ event: "jobs.tenant_export.step_failed", code });
        if (job.attempts >= job.maxAttempts) {
          await call(ctx.db, "fail", exportId, { code: code.replace(/[^a-z0-9_:.-]/g, "_") }).catch(() => undefined);
          return { outcome: "dead", code };
        }
        return { outcome: "retry", code };
      }
    },
  };
}

export const TENANT_EXPORT_HANDLERS = { [TENANT_EXPORT_KIND]: createTenantExportHandler() };
