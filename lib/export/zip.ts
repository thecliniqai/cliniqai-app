/**
 * V2-13c 13C-03 (SUB-06, D-6): an in-house streaming ZIP writer for the whole-clinic data export (no new dependency).
 *
 * Layout (APPNOTE 6.3.x, the subset every unzip reads): per entry a local file header with general-purpose bit 3 (sizes and
 * CRC follow the data in a data descriptor, signature 0x08074b50) and bit 11 (UTF-8 name), the data (raw deflate through
 * node:zlib, or stored), the data descriptor; at finish() the central directory and the end-of-central-directory record.
 *
 * Memory: bytes are streamed to the caller's sink as they are produced and the sink is awaited for every chunk
 * (backpressure); only the central directory records (≤ 65535 × (46 + name)) are kept. Entries are written one at a time.
 *
 * No ZIP64: an entry or archive over 0xFFFFFFFF bytes, or a 65536th entry, is refused with a ZipError; callers cap each
 * part at 2 GB (D-6). Times are written as MS-DOS date/time from the UTC fields of `mtime`, so a fixed mtime gives
 * byte-identical output on any server time zone.
 */
import { createHash } from "node:crypto";
import zlib from "node:zlib";

export type ZipErrorCode =
  | "ZIP_BAD_NAME"
  | "ZIP_ENTRY_OPEN"
  | "ZIP_FINISHED"
  | "ZIP_FAILED"
  | "ZIP_TOO_LARGE"
  | "ZIP_TOO_MANY_ENTRIES";

export class ZipError extends Error {
  readonly code: ZipErrorCode;
  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.name = "ZipError";
    this.code = code;
  }
}

export type ZipSink = (chunk: Uint8Array) => Promise<void> | void;

export type ZipEntryData =
  | Uint8Array
  | string
  | AsyncIterable<Uint8Array | string>
  | Iterable<Uint8Array>;

export interface ZipEntryOptions {
  /** Modification time; defaults to the writer's `mtime` option, else now. */
  mtime?: Date;
  /** Store without compression (already-compressed files such as JPEG/PDF). */
  store?: boolean;
}

export interface ZipEntryResult {
  name: string;
  /** Bytes of the entry's data as written (after deflate). */
  compressedSize: number;
  /** Bytes of the uncompressed data. */
  size: number;
  /** CRC-32 of the uncompressed data, unsigned. */
  crc32: number;
  /** SHA-256 of the uncompressed data, lowercase hex. */
  sha256: string;
}

export interface ZipWriterOptions {
  /** Default mtime for entries that do not pass one (deterministic output). */
  mtime?: Date;
}

/** ZIP without ZIP64: every size and offset field is 32-bit, the entry count 16-bit. */
export const ZIP_MAX_BYTES = 0xffffffff;
export const ZIP_MAX_ENTRIES = 0xffff;

const SIG_LOCAL = 0x04034b50;
const SIG_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_DESCRIPTOR = 1 << 3;
const FLAG_UTF8 = 1 << 11;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION_NEEDED = 20; // 2.0: deflate, data descriptor
const VERSION_MADE_BY = (3 << 8) | 20; // Unix host, spec 2.0: external attributes carry the mode
const EXTERNAL_ATTR_FILE = (0o100644 << 16) >>> 0; // regular file, rw-r--r--
const MAX_NAME_BYTES = 0xffff;

// --- CRC-32 -------------------------------------------------------------------------------------------------------
type Crc32Fn = (data: Uint8Array, prev: number) => number;

function tableCrc32(): Crc32Fn {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return (data, prev) => {
    let c = (prev ^ 0xffffffff) >>> 0;
    for (let i = 0; i < data.length; i++) c = table[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
}

const nativeCrc32 = (zlib as unknown as { crc32?: (data: Uint8Array, value?: number) => number }).crc32;
/** CRC-32 (IEEE) continuing from `prev` (0 to start): zlib.crc32 when the running Node has it (≥ 20.15/22.2), else a table. */
export const crc32: Crc32Fn =
  typeof nativeCrc32 === "function" ? (data, prev) => nativeCrc32(data, prev) >>> 0 : tableCrc32();

/** Exposed for tests: the table implementation, to cross-check zlib.crc32. */
export const crc32Table: Crc32Fn = tableCrc32();

// --- helpers ------------------------------------------------------------------------------------------------------
/**
 * Entry names are relative POSIX paths: no leading "/", no "\\", no NUL or other C0 control, no "." / ".." / empty
 * segment, no drive letter, not a directory ("x/"). Refusing here keeps a hostile file name in clinic data from producing
 * a zip-slip archive.
 */
export function validateEntryName(name: string): Uint8Array {
  const bad = (why: string): never => {
    throw new ZipError("ZIP_BAD_NAME", `Invalid ZIP entry name (${why})`);
  };
  if (name.length === 0) bad("empty");
  if (/[\u0000-\u001f\u007f]/.test(name)) bad("control character");
  if (name.includes("\\")) bad("backslash");
  if (name.startsWith("/")) bad("absolute");
  if (/^[A-Za-z]:/.test(name)) bad("drive letter");
  for (const segment of name.split("/")) {
    if (segment === "" || segment === "." || segment === "..") bad("empty, '.' or '..' segment");
  }
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(name)) bad("lone surrogate");
  const bytes = Buffer.from(name, "utf8");
  if (bytes.length > MAX_NAME_BYTES) bad("too long");
  return bytes;
}

function dosDateTime(date: Date): { time: number; date: number } {
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth() + 1;
  let day = date.getUTCDate();
  let hours = date.getUTCHours();
  let minutes = date.getUTCMinutes();
  let seconds = date.getUTCSeconds();
  if (Number.isNaN(date.getTime()) || year < 1980) {
    [year, month, day, hours, minutes, seconds] = [1980, 1, 1, 0, 0, 0];
  } else if (year > 2107) {
    [year, month, day, hours, minutes, seconds] = [2107, 12, 31, 23, 59, 58];
  }
  return {
    time: (hours << 11) | (minutes << 5) | Math.floor(seconds / 2),
    date: ((year - 1980) << 9) | (month << 5) | day,
  };
}

function toBytes(chunk: Uint8Array | string): Uint8Array {
  return typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
}

async function* chunksOf(data: ZipEntryData): AsyncGenerator<Uint8Array> {
  if (typeof data === "string" || data instanceof Uint8Array) {
    yield toBytes(data);
    return;
  }
  if (Symbol.asyncIterator in data) {
    for await (const chunk of data) yield toBytes(chunk);
    return;
  }
  for (const chunk of data) yield toBytes(chunk);
}

interface CentralRecord {
  nameBytes: Uint8Array;
  method: number;
  time: number;
  date: number;
  crc32: number;
  compressedSize: number;
  size: number;
  offset: number;
}

// --- writer -------------------------------------------------------------------------------------------------------
export class ZipWriter {
  private readonly sink: ZipSink;
  private readonly defaultMtime: Date | undefined;
  private readonly records: CentralRecord[] = [];
  private offset = 0;
  private open = false;
  private finished = false;
  private failed = false;

  constructor(sink: ZipSink, options: ZipWriterOptions = {}) {
    this.sink = sink;
    this.defaultMtime = options.mtime;
  }

  /** Bytes handed to the sink so far. */
  get bytesWritten(): number {
    return this.offset;
  }

  get entryCount(): number {
    return this.records.length;
  }

  private assertUsable(): void {
    if (this.failed) throw new ZipError("ZIP_FAILED", "ZIP writer failed earlier; the archive is incomplete");
    if (this.finished) throw new ZipError("ZIP_FINISHED", "ZIP writer is already finished");
    if (this.open) throw new ZipError("ZIP_ENTRY_OPEN", "Another ZIP entry is still being written");
  }

  private async emit(chunk: Uint8Array): Promise<void> {
    if (chunk.length === 0) return;
    if (this.offset + chunk.length > ZIP_MAX_BYTES) {
      throw new ZipError("ZIP_TOO_LARGE", "ZIP archive would exceed 4 GiB (ZIP64 is not supported)");
    }
    this.offset += chunk.length;
    await this.sink(chunk);
  }

  async addEntry(name: string, data: ZipEntryData, opts: ZipEntryOptions = {}): Promise<ZipEntryResult> {
    this.assertUsable();
    const nameBytes = validateEntryName(name);
    if (this.records.length >= ZIP_MAX_ENTRIES) {
      throw new ZipError("ZIP_TOO_MANY_ENTRIES", `ZIP archive cannot hold more than ${ZIP_MAX_ENTRIES} entries`);
    }
    this.open = true;
    try {
      const result = await this.writeEntry(name, nameBytes, data, opts);
      this.open = false;
      return result;
    } catch (error) {
      this.failed = true;
      this.open = false;
      throw error;
    }
  }

  private async writeEntry(
    name: string,
    nameBytes: Uint8Array,
    data: ZipEntryData,
    opts: ZipEntryOptions,
  ): Promise<ZipEntryResult> {
    const method = opts.store ? METHOD_STORE : METHOD_DEFLATE;
    const { time, date } = dosDateTime(opts.mtime ?? this.defaultMtime ?? new Date());
    const offset = this.offset;

    const header = Buffer.alloc(30 + nameBytes.length);
    header.writeUInt32LE(SIG_LOCAL, 0);
    header.writeUInt16LE(VERSION_NEEDED, 4);
    header.writeUInt16LE(FLAG_DESCRIPTOR | FLAG_UTF8, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    // CRC-32, compressed and uncompressed size stay 0: bit 3, they follow in the data descriptor.
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);
    header.set(nameBytes, 30);
    await this.emit(header);

    const hash = createHash("sha256");
    let crc = 0;
    let size = 0;
    const dataStart = this.offset;
    const account = (chunk: Uint8Array): void => {
      size += chunk.length;
      if (size > ZIP_MAX_BYTES) {
        throw new ZipError("ZIP_TOO_LARGE", "ZIP entry would exceed 4 GiB (ZIP64 is not supported)");
      }
      crc = crc32(chunk, crc);
      hash.update(chunk);
    };

    if (method === METHOD_STORE) {
      for await (const chunk of chunksOf(data)) {
        account(chunk);
        await this.emit(chunk);
      }
    } else {
      await this.deflateInto(chunksOf(data), account);
    }

    const compressedSize = this.offset - dataStart;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(size, 12);
    await this.emit(descriptor);

    this.records.push({ nameBytes, method, time, date, crc32: crc, compressedSize, size, offset });
    return { name, compressedSize, size, crc32: crc, sha256: hash.digest("hex") };
  }

  /** Pipes input through one raw-deflate stream; output is awaited into the sink chunk by chunk. */
  private async deflateInto(input: AsyncIterable<Uint8Array>, account: (chunk: Uint8Array) => void): Promise<void> {
    const deflate = zlib.createDeflateRaw({ level: 6 });
    const drained = (async () => {
      for await (const out of deflate as AsyncIterable<Buffer>) await this.emit(out);
    })();
    // Surface a consumer failure (sink error, size refusal) to the producer instead of waiting forever for 'drain'.
    let consumerError: unknown = null;
    const consumerFailed = drained.then(
      () => new Promise<never>(() => undefined),
      (error: unknown) => {
        consumerError = error;
        throw error;
      },
    );
    consumerFailed.catch(() => undefined);
    try {
      for await (const chunk of input) {
        if (consumerError) throw consumerError;
        account(chunk);
        if (chunk.length === 0) continue;
        if (!deflate.write(chunk)) {
          await Promise.race([new Promise<void>((resolve) => deflate.once("drain", () => resolve())), consumerFailed]);
        }
      }
      deflate.end();
      await drained;
    } catch (error) {
      deflate.destroy();
      await drained.catch(() => undefined);
      throw error;
    }
  }

  /** Writes the central directory and end record; the writer accepts nothing afterwards. */
  async finish(): Promise<{ bytes: number; entries: number }> {
    this.assertUsable();
    this.finished = true;
    try {
      const cdOffset = this.offset;
      for (const r of this.records) {
        const rec = Buffer.alloc(46 + r.nameBytes.length);
        rec.writeUInt32LE(SIG_CENTRAL, 0);
        rec.writeUInt16LE(VERSION_MADE_BY, 4);
        rec.writeUInt16LE(VERSION_NEEDED, 6);
        rec.writeUInt16LE(FLAG_DESCRIPTOR | FLAG_UTF8, 8);
        rec.writeUInt16LE(r.method, 10);
        rec.writeUInt16LE(r.time, 12);
        rec.writeUInt16LE(r.date, 14);
        rec.writeUInt32LE(r.crc32, 16);
        rec.writeUInt32LE(r.compressedSize, 20);
        rec.writeUInt32LE(r.size, 24);
        rec.writeUInt16LE(r.nameBytes.length, 28);
        // extra length 0, comment length 0, disk 0, internal attributes 0
        rec.writeUInt32LE(EXTERNAL_ATTR_FILE, 38);
        rec.writeUInt32LE(r.offset, 42);
        rec.set(r.nameBytes, 46);
        await this.emit(rec);
      }
      const cdSize = this.offset - cdOffset;
      const end = Buffer.alloc(22);
      end.writeUInt32LE(SIG_EOCD, 0);
      end.writeUInt16LE(this.records.length, 8);
      end.writeUInt16LE(this.records.length, 10);
      end.writeUInt32LE(cdSize, 12);
      end.writeUInt32LE(cdOffset, 16);
      await this.emit(end);
      return { bytes: this.offset, entries: this.records.length };
    } catch (error) {
      this.failed = true;
      throw error;
    }
  }
}
