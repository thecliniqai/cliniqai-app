/**
 * CLQ-32: the PNG rule (features/signatures/png.ts, and the server's inflate check in png-server.ts), used by the public
 * `/api/s/<token>` route and the desktop actions before any bytes reach the database (which walks the chunks again, 000212
 * private.signature_png_info). The decision is made on the bytes only, never the file's name or declared type: the chunk walk
 * (IHDR first, PLTE / tRNS / IDAT / IEND only, IEND last), every CRC, the dimensions, the size, and the inflated image data.
 */
import { crc32 as nodeCrc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64, crc32, inspectSignaturePng, keepSignatureChunks, SIGNATURE_MAX_BYTES } from "@/features/signatures/png";
import { verifySignaturePng } from "@/features/signatures/png-server";

const SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, nodeCrc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width: number, height: number, depth = 8, colorType = 6): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data.set([depth, colorType, 0, 0, 0], 8);
  return chunk("IHDR", data);
}

/** The raw scanlines of a transparent RGBA image (filter byte 0 per row). */
function raw(width: number, height: number): Uint8Array {
  return new Uint8Array(height * (1 + width * 4));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A well-formed RGBA PNG; `extra` chunks go between IHDR and IDAT. */
function png(width: number, height: number, extra: Uint8Array[] = []): Uint8Array {
  return concat(SIGNATURE, ihdr(width, height), ...extra, chunk("IDAT", deflateSync(raw(width, height))), chunk("IEND"));
}

const TINY_IDAT = chunk("IDAT", deflateSync(new Uint8Array(1), { level: 0 }));

describe("inspectSignaturePng (chunk walk)", () => {
  it("accepts a well-formed PNG within 600 x 200 and reports its size from IHDR", () => {
    expect(inspectSignaturePng(png(600, 200))).toEqual({ ok: true, width: 600, height: 200 });
    expect(inspectSignaturePng(png(1, 1))).toEqual({ ok: true, width: 1, height: 1 });
  });

  it("matches Node's CRC-32 (the check also runs in the browser, without zlib)", () => {
    const bytes = new TextEncoder().encode("IEND");
    expect(crc32(bytes)).toBe(nodeCrc32(bytes));
    expect(crc32(png(40, 20))).toBe(nodeCrc32(png(40, 20)));
  });

  it("refuses dimensions above 600 x 200, zero, or a huge 32-bit value", () => {
    expect(inspectSignaturePng(png(601, 100))).toEqual({ ok: false, reason: "dimensions" });
    expect(inspectSignaturePng(png(300, 201))).toEqual({ ok: false, reason: "dimensions" });
    expect(inspectSignaturePng(concat(SIGNATURE, ihdr(0, 100), TINY_IDAT, chunk("IEND")))).toEqual({ ok: false, reason: "dimensions" });
    expect(inspectSignaturePng(concat(SIGNATURE, ihdr(0x01000258, 100), TINY_IDAT, chunk("IEND")))).toEqual({ ok: false, reason: "dimensions" });
  });

  it("refuses other formats by their bytes (a JPEG, a GIF, an SVG)", () => {
    const jpeg = png(300, 100);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0], 0);
    expect(inspectSignaturePng(jpeg)).toEqual({ ok: false, reason: "not_png" });
    const svg = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg">${" ".repeat(100)}</svg>`);
    expect(inspectSignaturePng(svg)).toEqual({ ok: false, reason: "not_png" });
    const gif = png(300, 100);
    gif.set(new TextEncoder().encode("GIF89a"), 0);
    expect(inspectSignaturePng(gif)).toEqual({ ok: false, reason: "not_png" });
  });

  it("refuses a bad CRC, an IHDR that is not first, or a bad bit depth / colour type / interlace", () => {
    const badCrc = png(300, 100);
    badCrc[29] = badCrc[29]! ^ 0xff;
    expect(inspectSignaturePng(badCrc)).toEqual({ ok: false, reason: "not_png" });
    const notFirst = concat(SIGNATURE, chunk("tEXt", new TextEncoder().encode("comment\0synthetic")), ihdr(300, 100), chunk("IEND"));
    expect(inspectSignaturePng(notFirst)).toEqual({ ok: false, reason: "not_png" });
    const badDepth = concat(SIGNATURE, ihdr(300, 100, 4, 6), chunk("IDAT", deflateSync(raw(300, 100))), chunk("IEND"));
    expect(inspectSignaturePng(badDepth)).toEqual({ ok: false, reason: "not_png" });
    const ihdrData = ihdr(300, 100).slice(8, 21);
    ihdrData[12] = 1; // Adam7 interlace
    const interlaced = concat(SIGNATURE, chunk("IHDR", ihdrData), chunk("IDAT", deflateSync(raw(300, 100))), chunk("IEND"));
    expect(inspectSignaturePng(interlaced)).toEqual({ ok: false, reason: "not_png" });
  });

  it("refuses chunks outside the allowlist: an animation (acTL), text, a colour profile, a private chunk", () => {
    expect(inspectSignaturePng(png(300, 100, [chunk("acTL", new Uint8Array(8))]))).toEqual({ ok: false, reason: "not_png" });
    expect(inspectSignaturePng(png(300, 100, [chunk("tEXt", new TextEncoder().encode("k\0v"))]))).toEqual({ ok: false, reason: "not_png" });
    expect(inspectSignaturePng(png(300, 100, [chunk("iCCP", new Uint8Array(10))]))).toEqual({ ok: false, reason: "not_png" });
    expect(inspectSignaturePng(png(300, 100, [chunk("prVt", new Uint8Array(4))]))).toEqual({ ok: false, reason: "not_png" });
  });

  it("accepts tRNS before the image data, and refuses split IDAT runs or a palette image without PLTE", () => {
    const gray = concat(SIGNATURE, ihdr(4, 2, 8, 0), chunk("tRNS", new Uint8Array(2)), chunk("IDAT", deflateSync(new Uint8Array(10))), chunk("IEND"));
    expect(inspectSignaturePng(gray)).toEqual({ ok: true, width: 4, height: 2 });
    const data = deflateSync(raw(300, 100));
    const split = concat(
      SIGNATURE,
      ihdr(300, 100),
      chunk("IDAT", data.subarray(0, 10)),
      chunk("tRNS", new Uint8Array(6)),
      chunk("IDAT", data.subarray(10)),
      chunk("IEND"),
    );
    expect(inspectSignaturePng(split)).toEqual({ ok: false, reason: "not_png" });
    const palette = concat(SIGNATURE, ihdr(4, 2, 8, 3), chunk("IDAT", deflateSync(new Uint8Array(10))), chunk("IEND"));
    expect(inspectSignaturePng(palette)).toEqual({ ok: false, reason: "not_png" });
  });

  it("refuses a truncated PNG, trailing data after IEND, and a second image appended", () => {
    expect(inspectSignaturePng(png(300, 100).subarray(0, 70))).toEqual({ ok: false, reason: "truncated" });
    expect(inspectSignaturePng(concat(png(300, 100), new Uint8Array(4))).ok).toBe(false);
    expect(inspectSignaturePng(concat(png(300, 100), png(300, 100).subarray(8))).ok).toBe(false);
  });

  it("refuses too small and above 150 KB", () => {
    expect(inspectSignaturePng(new Uint8Array(10))).toEqual({ ok: false, reason: "size" });
    const big = png(300, 100, [chunk("tRNS", new Uint8Array(SIGNATURE_MAX_BYTES))]);
    expect(inspectSignaturePng(big)).toEqual({ ok: false, reason: "size" });
  });
});

describe("keepSignatureChunks (the browser's export, before upload)", () => {
  it("drops a browser's metadata chunks (Safari iDOT, sRGB, pHYs) and keeps tRNS and the pixels", () => {
    const meta = [chunk("sRGB", new Uint8Array(1)), chunk("pHYs", new Uint8Array(9)), chunk("iDOT", new Uint8Array(28))];
    const exported = png(300, 100, meta);
    expect(inspectSignaturePng(exported).ok).toBe(false);
    const kept = keepSignatureChunks(exported)!;
    expect(kept).toEqual(png(300, 100));
    expect(verifySignaturePng(kept)).toEqual({ ok: true, width: 300, height: 100 });
    const withTrns = png(300, 100, [chunk("tRNS", new Uint8Array(6))]);
    expect(keepSignatureChunks(withTrns)).toEqual(withTrns);
  });

  it("refuses an unknown critical chunk and bytes that are not a PNG", () => {
    expect(keepSignatureChunks(png(300, 100, [chunk("ABCD", new Uint8Array(4))]))).toBeNull();
    expect(keepSignatureChunks(new TextEncoder().encode("GIF89a and more bytes"))).toBeNull();
  });
});

describe("verifySignaturePng (server: bounded inflate)", () => {
  it("accepts image data that inflates to exactly the scanlines of the IHDR size", () => {
    expect(verifySignaturePng(png(600, 200))).toEqual({ ok: true, width: 600, height: 200 });
  });

  it("refuses a deflate bomb (more data than the dimensions allow) and short image data", () => {
    const bomb = concat(SIGNATURE, ihdr(10, 10), chunk("IDAT", deflateSync(new Uint8Array(5_000_000))), chunk("IEND"));
    expect(bomb.length).toBeLessThan(SIGNATURE_MAX_BYTES);
    expect(inspectSignaturePng(bomb).ok).toBe(true);
    expect(verifySignaturePng(bomb)).toEqual({ ok: false, reason: "not_png" });
    const short = concat(SIGNATURE, ihdr(300, 100), chunk("IDAT", deflateSync(raw(300, 50))), chunk("IEND"));
    expect(verifySignaturePng(short)).toEqual({ ok: false, reason: "not_png" });
  });

  it("refuses image data that is not zlib, or a scanline filter type above 4", () => {
    const garbage = concat(SIGNATURE, ihdr(10, 10), chunk("IDAT", new Uint8Array(40).fill(7)), chunk("IEND"));
    expect(verifySignaturePng(garbage)).toEqual({ ok: false, reason: "not_png" });
    const rows = raw(10, 10);
    rows[0] = 9;
    const badFilter = concat(SIGNATURE, ihdr(10, 10), chunk("IDAT", deflateSync(rows)), chunk("IEND"));
    expect(verifySignaturePng(badFilter)).toEqual({ ok: false, reason: "not_png" });
  });
});

describe("base64 round trip", () => {
  it("returns the same bytes", () => {
    const bytes = png(300, 100);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  it("refuses text that is not base64 (no partial decode)", () => {
    expect(base64ToBytes("not base64!")).toBeNull();
    expect(base64ToBytes("")).toBeNull();
    expect(base64ToBytes("A".repeat(204_801))).toBeNull();
  });
});
