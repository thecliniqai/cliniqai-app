/**
 * CLQ-32: the browser-side clean-up of a signature (features/signatures/image.ts): paper becomes transparent, ink near-black, the
 * edges are trimmed to the ink, and the result fits within 600 x 200. The canvas glue is exercised in the e2e specs; these are the
 * pixel rules it applies.
 */
import { describe, expect, it } from "vitest";
import { fitWithin, inkBounds, inkify, INK_RGB, luminance, paperLevel } from "@/features/signatures/image";

/** A width x height RGBA image of one colour. */
function image(width: number, height: number, rgba: [number, number, number, number]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return data;
}
function setPixel(data: Uint8ClampedArray, width: number, x: number, y: number, rgba: [number, number, number, number]) {
  data.set(rgba, (y * width + x) * 4);
}
function alphaAt(data: Uint8ClampedArray, width: number, x: number, y: number) {
  return data[(y * width + x) * 4 + 3];
}

describe("luminance and paperLevel", () => {
  it("treats a transparent pixel as white paper", () => {
    expect(luminance(0, 0, 0, 0)).toBe(255);
    expect(luminance(0, 0, 0, 255)).toBe(0);
  });

  it("finds the paper of a greyish photo (most pixels) and never goes below 96", () => {
    const photo = image(10, 10, [200, 200, 200, 255]);
    for (let x = 0; x < 10; x++) setPixel(photo, 10, x, 5, [30, 30, 60, 255]);
    expect(Math.round(paperLevel(photo))).toBe(200);
    expect(paperLevel(image(4, 4, [10, 10, 10, 255]))).toBe(96);
  });
});

describe("inkify", () => {
  it("makes greyish paper transparent and blue ink solid near-black", () => {
    const photo = image(10, 10, [200, 200, 200, 255]);
    setPixel(photo, 10, 3, 3, [20, 40, 140, 255]);
    inkify(photo);
    expect(alphaAt(photo, 10, 0, 0)).toBe(0);
    expect(alphaAt(photo, 10, 3, 3)).toBe(255);
    expect(Array.from(photo.subarray((3 * 10 + 3) * 4, (3 * 10 + 3) * 4 + 3))).toEqual([...INK_RGB]);
  });

  it("gives a mid-grey stroke edge a partial alpha (anti-aliasing kept)", () => {
    const photo = image(10, 10, [240, 240, 240, 255]);
    setPixel(photo, 10, 1, 1, [150, 150, 150, 255]);
    inkify(photo);
    const alpha = alphaAt(photo, 10, 1, 1)!;
    expect(alpha).toBeGreaterThan(0);
    expect(alpha).toBeLessThan(255);
  });
});

describe("inkBounds", () => {
  it("is the box around the ink plus the margin, kept inside the image", () => {
    const data = image(100, 50, [0, 0, 0, 0]);
    setPixel(data, 100, 20, 10, [17, 17, 17, 255]);
    setPixel(data, 100, 70, 30, [17, 17, 17, 255]);
    expect(inkBounds(data, 100, 50, 6)).toEqual({ x: 14, y: 4, width: 63, height: 33 });
    setPixel(data, 100, 0, 49, [17, 17, 17, 255]);
    expect(inkBounds(data, 100, 50, 6)).toEqual({ x: 0, y: 4, width: 77, height: 46 });
  });

  it("ignores faint specks and is null for a blank image", () => {
    const data = image(20, 20, [0, 0, 0, 0]);
    setPixel(data, 20, 5, 5, [17, 17, 17, 20]);
    expect(inkBounds(data, 20, 20)).toBeNull();
  });
});

describe("fitWithin", () => {
  it("scales a wide or tall signature into 600 x 200 keeping its shape, and never enlarges", () => {
    expect(fitWithin(1200, 200)).toEqual({ width: 600, height: 100 });
    expect(fitWithin(300, 400)).toEqual({ width: 150, height: 200 });
    expect(fitWithin(120, 40)).toEqual({ width: 120, height: 40 });
    expect(fitWithin(5000, 1)).toEqual({ width: 600, height: 1 });
  });
});
