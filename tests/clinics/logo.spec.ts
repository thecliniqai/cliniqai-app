/**
 * CLQ-33: the clinic logo's checks (pure; no database). What the server accepts as a logo (magic bytes and structure, not the file name or the
 * declared type), the only object name a logo may have, the loader that turns the clinic's recorded object into the data URI a prescription
 * prints (SHA-256 and bytes checked again, never a URL), and the browser's trim step.
 */
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inspectLogo, isLogoPathOf, LOGO_MAX_BYTES } from "@/features/clinics/logo";
import { loadClinicLogoDataUri, md5Hex, sha256Hex, verifyLogoBytes } from "@/features/clinics/logo-server";
import { logoContentBounds } from "@/features/clinics/logo-image";
import { syntheticPng } from "../helpers/rx-pdf-fixtures";

const TENANT = "0a0a0a0a-0000-4000-8000-0000000000a1";
const OTHER = "0b0b0b0b-0000-4000-8000-0000000000b1";
const PATH = `${TENANT}/logo-12345678-1234-4123-8123-123456789abc.png`;

/** A minimal baseline JPEG structure: SOI, APP0, SOF0 (w x h), SOS with a few data bytes, EOI. Enough for the marker walk. */
function syntheticJpeg(width: number, height: number, pad = 80): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof0 = [0xff, 0xc0, 0x00, 0x0b, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x01, 0x01, 0x11, 0x00];
  const sos = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00];
  return Buffer.from([0xff, 0xd8, ...app0, ...sof0, ...sos, ...new Array(pad).fill(0x55), 0xff, 0xd9]);
}

function fakeStorage(objects: Record<string, Buffer>) {
  const asked: string[] = [];
  return {
    asked,
    storage: {
      from(bucket: string) {
        return {
          async download(path: string) {
            asked.push(`${bucket}:${path}`);
            const bytes = objects[path];
            return bytes ? { data: new Blob([new Uint8Array(bytes)]), error: null } : { data: null, error: { message: "Object not found" } };
          },
        };
      },
    },
  };
}

describe("what counts as a logo", () => {
  it("a PNG within 600 x 200 and 256 KB is a PNG logo of its pixel size", () => {
    expect(inspectLogo(syntheticPng(600, 200))).toEqual({ ok: true, kind: "png", width: 600, height: 200 });
    expect(verifyLogoBytes(syntheticPng(300, 80))).toEqual({ ok: true, kind: "png", width: 300, height: 80 });
  });

  it("a JPEG is recognised by its markers and its frame size", () => {
    expect(inspectLogo(syntheticJpeg(320, 120))).toEqual({ ok: true, kind: "jpeg", width: 320, height: 120 });
    expect(verifyLogoBytes(syntheticJpeg(320, 120)).ok).toBe(true);
  });

  it("larger than 600 x 200 is refused (the browser fits it first)", () => {
    expect(inspectLogo(syntheticPng(601, 100))).toEqual({ ok: false, reason: "dimensions" });
    expect(inspectLogo(syntheticJpeg(300, 201))).toEqual({ ok: false, reason: "dimensions" });
  });

  it("SVG, GIF, HTML or a truncated JPEG is not a logo, whatever it is called", () => {
    expect(inspectLogo(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`.padEnd(100, " "))).ok).toBe(false);
    expect(inspectLogo(Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(100)])).ok).toBe(false);
    expect(inspectLogo(Buffer.from("<html><body>not an image</body></html>".padEnd(100, " "))).ok).toBe(false);
    expect(inspectLogo(syntheticJpeg(100, 50).subarray(0, 60)).ok).toBe(false);
  });

  it("too small or above 256 KB is refused by size", () => {
    expect(inspectLogo(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toEqual({ ok: false, reason: "size" });
    expect(inspectLogo(Buffer.concat([syntheticJpeg(10, 10), Buffer.alloc(LOGO_MAX_BYTES)]))).toEqual({ ok: false, reason: "size" });
  });

  it("a PNG whose image data does not inflate to its declared size passes the walk but not the server check", () => {
    // IHDR says 60 x 20, the image data is that of 40 x 20; every CRC is correct, so only the inflate check can tell.
    const small = syntheticPng(40, 20);
    const ihdrAt = 8;
    const ihdr = Buffer.from(small.subarray(ihdrAt + 8, ihdrAt + 8 + 13));
    ihdr.writeUInt32BE(60, 0);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(13);
    const body = Buffer.concat([Buffer.from("IHDR", "ascii"), ihdr]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    const bad = Buffer.concat([small.subarray(0, 8), head, body, crc, small.subarray(ihdrAt + 25)]);
    expect(inspectLogo(bad)).toEqual({ ok: true, kind: "png", width: 60, height: 20 });
    expect(verifyLogoBytes(bad).ok).toBe(false);
  });
});

describe("the logo's object name", () => {
  it("is `<clinic>/logo-<uuid>.png|jpg` of the clinic itself, nothing else", () => {
    expect(isLogoPathOf(TENANT, PATH)).toBe(true);
    expect(isLogoPathOf(TENANT, PATH.replace(".png", ".jpg"))).toBe(true);
    expect(isLogoPathOf(OTHER, PATH)).toBe(false);
    expect(isLogoPathOf(TENANT, `${TENANT}/../${OTHER}/logo-12345678-1234-4123-8123-123456789abc.png`)).toBe(false);
    expect(isLogoPathOf(TENANT, `${TENANT}/logo.svg`)).toBe(false);
    expect(isLogoPathOf(TENANT, "https://example.test/logo.png")).toBe(false);
    expect(isLogoPathOf(TENANT, null)).toBe(false);
  });
});

describe("loadClinicLogoDataUri: the only way a logo reaches a prescription", () => {
  const png = syntheticPng(300, 100);

  it("downloads the clinic's recorded object from the private bucket and returns it when the SHA-256 and the bytes check", async () => {
    const db = fakeStorage({ [PATH]: png });
    expect(await loadClinicLogoDataUri(db, TENANT, PATH, sha256Hex(png))).toBe(`data:image/png;base64,${png.toString("base64")}`);
    expect(db.asked).toEqual([`clinic-logos:${PATH}`]);
  });

  it("a changed object (SHA-256 mismatch) is not used", async () => {
    const changed = syntheticPng(300, 101);
    expect(await loadClinicLogoDataUri(fakeStorage({ [PATH]: changed }), TENANT, PATH, sha256Hex(png))).toBeNull();
  });

  it("another clinic's path, a URL or a malformed hash is never downloaded", async () => {
    const db = fakeStorage({ [PATH]: png });
    expect(await loadClinicLogoDataUri(db, OTHER, PATH, sha256Hex(png))).toBeNull();
    expect(await loadClinicLogoDataUri(db, TENANT, "https://example.test/logo.png", sha256Hex(png))).toBeNull();
    expect(await loadClinicLogoDataUri(db, TENANT, PATH, "not-a-hash")).toBeNull();
    expect(db.asked).toEqual([]);
  });

  it("an object that matches its hash but is not a logo is not used; a missing one is no logo", async () => {
    const html = Buffer.from("<html>synthetic</html>".padEnd(120, " "));
    expect(await loadClinicLogoDataUri(fakeStorage({ [PATH]: html }), TENANT, PATH, sha256Hex(html))).toBeNull();
    expect(await loadClinicLogoDataUri(fakeStorage({}), TENANT, PATH, sha256Hex(png))).toBeNull();
  });

  it("the hashes the upload records are the object's SHA-256 and MD5 (the database compares the MD5 with the stored ETag)", () => {
    expect(sha256Hex(png)).toBe(createHash("sha256").update(png).digest("hex"));
    expect(md5Hex(png)).toBe(createHash("md5").update(png).digest("hex"));
  });
});

describe("the browser's trim step", () => {
  function rgba(width: number, height: number, ink: (x: number, y: number) => [number, number, number, number]): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(ink(x, y), (y * width + x) * 4);
    return data;
  }

  it("trims transparent and near-white edges to the ink, keeping a small margin", () => {
    const data = rgba(100, 50, (x, y) => (x >= 20 && x < 60 && y >= 10 && y < 30 ? [10, 40, 90, 255] : x < 50 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
    expect(logoContentBounds(data, 100, 50, 4)).toEqual({ x: 16, y: 6, width: 48, height: 28 });
  });

  it("an empty image (all paper or transparent) has no bounds", () => {
    expect(logoContentBounds(rgba(10, 10, () => [250, 250, 250, 255]), 10, 10)).toBeNull();
    expect(logoContentBounds(rgba(10, 10, () => [0, 0, 0, 0]), 10, 10)).toBeNull();
  });
});
