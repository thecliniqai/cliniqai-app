/**
 * V2-13c 13C-03 (SUB-06, D-6): the in-house streaming ZIP writer (lib/export/zip.ts). Archives are checked by Info-ZIP
 * `unzip -t` / `unzip -p` (CI has it; a missing unzip fails these tests rather than skipping them), by a minimal central
 * directory parser here, and against independently computed CRC-32 / SHA-256. Synthetic bytes only.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crc32Table, ZipError, ZipWriter, ZIP_MAX_ENTRIES, type ZipEntryResult } from "@/lib/export/zip";

const FIXED_MTIME = new Date("2026-11-30T10:21:34Z");

/** Deterministic pseudo-random bytes (xorshift32), so failures reproduce. */
function pseudoRandom(length: number, seed: number): Buffer {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

async function* inChunks(data: Buffer, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < data.length; i += size) {
    await Promise.resolve();
    yield data.subarray(i, Math.min(i + size, data.length));
  }
}

function collector(): { sink: (chunk: Uint8Array) => Promise<void>; buffer: () => Buffer } {
  const chunks: Buffer[] = [];
  return {
    sink: async (chunk) => {
      await Promise.resolve();
      chunks.push(Buffer.from(chunk));
    },
    buffer: () => Buffer.concat(chunks),
  };
}

function unzip(args: string[]): Buffer {
  return execFileSync("unzip", args, { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C.UTF-8" } });
}

interface CentralEntry {
  name: string;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  size: number;
  offset: number;
}

/** Minimal parser: end-of-central-directory (no comment) → central directory records. */
function parseCentralDirectory(zip: Buffer): { entries: CentralEntry[]; totalEntries: number; cdOffset: number } {
  const eocd = zip.length - 22;
  expect(zip.readUInt32LE(eocd)).toBe(0x06054b50);
  const totalEntries = zip.readUInt16LE(eocd + 10);
  const cdSize = zip.readUInt32LE(eocd + 12);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  expect(cdOffset + cdSize).toBe(eocd);
  const entries: CentralEntry[] = [];
  let p = cdOffset;
  while (p < eocd) {
    expect(zip.readUInt32LE(p)).toBe(0x02014b50);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    entries.push({
      flags: zip.readUInt16LE(p + 8),
      method: zip.readUInt16LE(p + 10),
      dosTime: zip.readUInt16LE(p + 12),
      dosDate: zip.readUInt16LE(p + 14),
      crc32: zip.readUInt32LE(p + 16),
      compressedSize: zip.readUInt32LE(p + 20),
      size: zip.readUInt32LE(p + 24),
      offset: zip.readUInt32LE(p + 42),
      name: zip.subarray(p + 46, p + 46 + nameLength).toString("utf8"),
    });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return { entries, totalEntries, cdOffset };
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const zlibCrc32 = (zlib as unknown as { crc32: (data: Uint8Array) => number }).crc32;

describe("ZipWriter: a multi-entry archive", () => {
  const big = pseudoRandom(5 * 1024 * 1024 + 123, 0xc0ffee);
  const notes = "Synthetic visit note\n".repeat(2000);
  const report = "Synthetic report: रिपोर्ट — no PHI\n";
  const storedBytes = pseudoRandom(70_000, 42);
  const expected: Record<string, Buffer> = {
    "README.md": Buffer.from("# Export\n\nSynthetic.\n"),
    "data/empty.csv": Buffer.alloc(0),
    "data/visits.csv": Buffer.from(notes),
    "files/blob.bin": big,
    "files/रिपोर्ट.txt": Buffer.from(report),
    "files/stored.bin": storedBytes,
  };
  let dir: string;
  let file: string;
  let zip: Buffer;
  let results: ZipEntryResult[];
  let finish: { bytes: number; entries: number };

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "clinicos-zip-"));
    file = path.join(dir, "export.zip");
    const out = collector();
    const writer = new ZipWriter(out.sink, { mtime: FIXED_MTIME });
    results = [
      await writer.addEntry("README.md", "# Export\n\nSynthetic.\n"),
      await writer.addEntry("data/empty.csv", new Uint8Array(0)),
      await writer.addEntry("data/visits.csv", [Buffer.from(notes.slice(0, 1000)), Buffer.from(notes.slice(1000))]),
      await writer.addEntry("files/blob.bin", inChunks(big, 64 * 1024)),
      await writer.addEntry("files/रिपोर्ट.txt", Buffer.from(report)),
      await writer.addEntry("files/stored.bin", inChunks(storedBytes, 10_000), { store: true }),
    ];
    finish = await writer.finish();
    zip = out.buffer();
    writeFileSync(file, zip);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("passes `unzip -t`", () => {
    const output = unzip(["-t", file]).toString("utf8");
    expect(output).toContain("No errors detected");
  });

  it("round-trips every entry through `unzip -p`", () => {
    for (const [name, bytes] of Object.entries(expected)) {
      const back = unzip(["-p", file, name]);
      expect(back.length, name).toBe(bytes.length);
      expect(back.equals(bytes), name).toBe(true);
    }
  });

  it("returns CRC-32, SHA-256 and sizes matching independent computation", () => {
    expect(results.map((r) => r.name)).toEqual(Object.keys(expected));
    for (const r of results) {
      const bytes = expected[r.name]!;
      expect(r.size).toBe(bytes.length);
      expect(r.sha256).toBe(sha256(bytes));
      expect(r.crc32).toBe(crc32Table(bytes, 0));
      expect(r.crc32).toBe(zlibCrc32(bytes) >>> 0);
    }
    expect(results.find((r) => r.name === "data/visits.csv")!.compressedSize).toBeLessThan(notes.length / 10);
    expect(results.find((r) => r.name === "files/stored.bin")!.compressedSize).toBe(storedBytes.length);
    expect(finish).toEqual({ bytes: zip.length, entries: 6 });
  });

  it("writes a central directory with sizes, bit 3 (data descriptor), bit 11 (UTF-8) and the fixed DOS time", () => {
    const { entries, totalEntries } = parseCentralDirectory(zip);
    expect(totalEntries).toBe(6);
    expect(entries.map((e) => e.name)).toEqual(Object.keys(expected));
    for (const [i, e] of entries.entries()) {
      const r = results[i]!;
      expect(e.flags & 0x0008).toBe(0x0008);
      expect(e.flags & 0x0800).toBe(0x0800);
      expect(e.method).toBe(e.name === "files/stored.bin" ? 0 : 8);
      expect([e.crc32, e.size, e.compressedSize]).toEqual([r.crc32, r.size, r.compressedSize]);
      // 2026-11-30 10:21:34 UTC
      expect(e.dosDate).toBe(((2026 - 1980) << 9) | (11 << 5) | 30);
      expect(e.dosTime).toBe((10 << 11) | (21 << 5) | 17);
      // local header at the recorded offset, sizes zero there (bit 3), descriptor after the data
      expect(zip.readUInt32LE(e.offset)).toBe(0x04034b50);
      expect(zip.readUInt16LE(e.offset + 6) & 0x0808).toBe(0x0808);
      expect(zip.readUInt32LE(e.offset + 18)).toBe(0);
      const nameLength = zip.readUInt16LE(e.offset + 26);
      const descriptor = e.offset + 30 + nameLength + e.compressedSize;
      expect(zip.readUInt32LE(descriptor)).toBe(0x08074b50);
      expect(zip.readUInt32LE(descriptor + 4)).toBe(e.crc32);
      expect(zip.readUInt32LE(descriptor + 8)).toBe(e.compressedSize);
      expect(zip.readUInt32LE(descriptor + 12)).toBe(e.size);
    }
  });

  it("is byte-identical for the same input and mtime", async () => {
    const again = collector();
    const writer = new ZipWriter(again.sink, { mtime: FIXED_MTIME });
    await writer.addEntry("README.md", "# Export\n\nSynthetic.\n");
    await writer.addEntry("data/empty.csv", new Uint8Array(0));
    await writer.addEntry("data/visits.csv", notes);
    await writer.addEntry("files/blob.bin", big);
    await writer.addEntry("files/रिपोर्ट.txt", report);
    await writer.addEntry("files/stored.bin", storedBytes, { store: true });
    await writer.finish();
    expect(again.buffer().equals(zip)).toBe(true);
  });
});

describe("ZipWriter: refusals", () => {
  it.each(["../x", "a/../../x", "/abs", "a\\b", "a\u0000b", "", "a//b", "./a", "dir/", "C:/x", "a\nb", "\uD800x"])(
    "refuses the entry name %j",
    async (name) => {
      const writer = new ZipWriter(() => undefined);
      await expect(writer.addEntry(name, "x")).rejects.toMatchObject({ name: "ZipError", code: "ZIP_BAD_NAME" });
      // a refused name writes nothing and leaves the writer usable
      expect(writer.bytesWritten).toBe(0);
      await expect(writer.addEntry("ok.txt", "x")).resolves.toMatchObject({ size: 1 });
    },
  );

  it("refuses a second entry while one is open, then continues", async () => {
    const out = collector();
    const writer = new ZipWriter(out.sink, { mtime: FIXED_MTIME });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield Buffer.from("first ");
      await gate;
      yield Buffer.from("entry");
    }
    const first = writer.addEntry("a.txt", slow());
    const second = writer.addEntry("b.txt", "x");
    await expect(second).rejects.toBeInstanceOf(ZipError);
    await expect(second).rejects.toMatchObject({ code: "ZIP_ENTRY_OPEN" });
    await expect(writer.finish()).rejects.toMatchObject({ code: "ZIP_ENTRY_OPEN" });
    release();
    await expect(first).resolves.toMatchObject({ size: 11 });
    await writer.addEntry("b.txt", "x");
    await expect(writer.finish()).resolves.toMatchObject({ entries: 2 });
  });

  it("refuses adding or finishing after finish", async () => {
    const writer = new ZipWriter(() => undefined);
    await writer.addEntry("a.txt", "a");
    await writer.finish();
    await expect(writer.addEntry("b.txt", "b")).rejects.toMatchObject({ code: "ZIP_FINISHED" });
    await expect(writer.finish()).rejects.toMatchObject({ code: "ZIP_FINISHED" });
  });

  it("propagates a sink failure mid-deflate without hanging and refuses further use", async () => {
    let calls = 0;
    const writer = new ZipWriter(() => {
      calls += 1;
      if (calls === 3) throw new Error("storage write failed");
    });
    await expect(writer.addEntry("big.bin", inChunks(pseudoRandom(2 * 1024 * 1024, 7), 16 * 1024))).rejects.toThrow(
      "storage write failed",
    );
    await expect(writer.addEntry("next.txt", "x")).rejects.toMatchObject({ code: "ZIP_FAILED" });
    await expect(writer.finish()).rejects.toMatchObject({ code: "ZIP_FAILED" });
  });

  it("refuses entry 65536 (no ZIP64) and the 65535-entry archive passes `unzip -t`", async () => {
    const out = collector();
    const writer = new ZipWriter(out.sink, { mtime: FIXED_MTIME });
    for (let i = 0; i < ZIP_MAX_ENTRIES; i++) await writer.addEntry(`e/${i}`, "", { store: true });
    await expect(writer.addEntry("one-too-many", "", { store: true })).rejects.toMatchObject({
      code: "ZIP_TOO_MANY_ENTRIES",
    });
    await expect(writer.finish()).resolves.toMatchObject({ entries: ZIP_MAX_ENTRIES });
    const dir = mkdtempSync(path.join(tmpdir(), "clinicos-zip-"));
    try {
      const file = path.join(dir, "many.zip");
      writeFileSync(file, out.buffer());
      expect(unzip(["-tq", file]).toString("utf8")).toContain("No errors detected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("ZipWriter: memory", () => {
  // V2-14 close: this used to bound the worker's RSS growth (< 64 MB). RSS counts garbage the GC has not collected yet and
  // whatever else the worker does, so a full run failed it by 1.5 MB (68681728 vs 67108864) with nothing retained. The
  // property is now measured directly: at every 1 MB input block, the bytes taken in minus the compressed bytes already
  // handed to the sink (what the writer can be holding) stay under 4 MB, and the sink has received output before the
  // input ends (it streams; it does not buffer the entry).
  it("streams a 64 MB entry: never holds more than 4 MB between input and sink", async () => {
    const block = pseudoRandom(1024 * 1024, 99);
    let bytes = 0;
    let fed = 0;
    let maxInFlight = 0;
    let sunkBeforeLastBlock = 0;
    async function* sixtyFourMb(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 64; i++) {
        await Promise.resolve();
        maxInFlight = Math.max(maxInFlight, fed - bytes);
        if (i === 63) sunkBeforeLastBlock = bytes;
        fed += block.length;
        yield block;
      }
    }
    const writer = new ZipWriter(async (chunk) => {
      await Promise.resolve();
      bytes += chunk.length;
    });
    const result = await writer.addEntry("big.bin", sixtyFourMb());
    await writer.finish();
    expect(result.size).toBe(64 * 1024 * 1024);
    expect(bytes).toBe(writer.bytesWritten);
    expect(bytes).toBeGreaterThan(64 * 1024 * 1024); // random data does not compress: everything went through the sink
    expect(sunkBeforeLastBlock).toBeGreaterThan(32 * 1024 * 1024);
    expect(maxInFlight).toBeLessThan(4 * 1024 * 1024);
  }, 60_000);
});
