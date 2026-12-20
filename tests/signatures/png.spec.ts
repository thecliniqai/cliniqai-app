/**
 * CLQ-32: the server's PNG check (features/signatures/png.ts), used by the public `/api/s/<token>` route and the desktop actions before
 * any bytes reach the database (which checks them again, 000212 private.signature_png_info). The decision is made on the bytes only:
 * magic number, IHDR dimensions, IEND tail and size; never the file's name or declared type.
 */
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64, inspectSignaturePng, SIGNATURE_MAX_BYTES } from "@/features/signatures/png";

const HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
const TAIL = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

function png(width: number, height: number, padding = 30): Uint8Array {
  const out = new Uint8Array(HEAD.length + 8 + 9 + padding + TAIL.length);
  out.set(HEAD, 0);
  const view = new DataView(out.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  out.set([8, 6, 0, 0, 0], 24);
  out.set(TAIL, out.length - TAIL.length);
  return out;
}

describe("inspectSignaturePng", () => {
  it("accepts a PNG within 600 x 200 and reports its size from IHDR", () => {
    expect(inspectSignaturePng(png(600, 200))).toEqual({ ok: true, width: 600, height: 200 });
    expect(inspectSignaturePng(png(1, 1))).toEqual({ ok: true, width: 1, height: 1 });
  });

  it("refuses dimensions above 600 x 200, zero, or a huge 32-bit value", () => {
    expect(inspectSignaturePng(png(601, 100))).toEqual({ ok: false, reason: "dimensions" });
    expect(inspectSignaturePng(png(300, 201))).toEqual({ ok: false, reason: "dimensions" });
    expect(inspectSignaturePng(png(0, 100))).toEqual({ ok: false, reason: "dimensions" });
    expect(inspectSignaturePng(png(0x01000258, 100))).toEqual({ ok: false, reason: "dimensions" });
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

  it("refuses a PNG whose IHDR is not first (a different chunk length)", () => {
    const bytes = png(300, 100);
    bytes[11] = 14;
    expect(inspectSignaturePng(bytes)).toEqual({ ok: false, reason: "not_png" });
  });

  it("refuses a truncated PNG (no IEND at the end) and trailing data after IEND", () => {
    expect(inspectSignaturePng(png(300, 100).subarray(0, 70))).toEqual({ ok: false, reason: "truncated" });
    const trailing = new Uint8Array(png(300, 100).length + 4);
    trailing.set(png(300, 100), 0);
    expect(inspectSignaturePng(trailing)).toEqual({ ok: false, reason: "truncated" });
  });

  it("refuses too small and above 150 KB", () => {
    expect(inspectSignaturePng(new Uint8Array(10))).toEqual({ ok: false, reason: "size" });
    expect(inspectSignaturePng(png(300, 100, SIGNATURE_MAX_BYTES))).toEqual({ ok: false, reason: "size" });
    const atLimit = png(300, 100, SIGNATURE_MAX_BYTES - HEAD.length - 17 - TAIL.length);
    expect(atLimit.length).toBe(SIGNATURE_MAX_BYTES);
    expect(inspectSignaturePng(atLimit)).toEqual({ ok: true, width: 300, height: 100 });
  });
});

describe("base64 round trip", () => {
  it("returns the same bytes", () => {
    const bytes = png(300, 100, 4000);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  it("refuses text that is not base64 (no partial decode)", () => {
    expect(base64ToBytes("not base64!")).toBeNull();
    expect(base64ToBytes("")).toBeNull();
    expect(base64ToBytes("A".repeat(204_801))).toBeNull();
  });
});
