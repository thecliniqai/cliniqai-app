/**
 * Geometry assertions for layout bugs (CLQ-5, CLQ-7, CLQ-8): measured from the rendered boxes, never from class names.
 * A 0.5 px tolerance absorbs sub-pixel rounding.
 */
import type { Locator } from "@playwright/test";
import { expect } from "../fixtures";

const TOLERANCE = 0.5;

type Box = { x: number; y: number; width: number; height: number };

async function box(locator: Locator, what: string): Promise<Box> {
  const b = await locator.boundingBox();
  if (!b) throw new Error(`${what} has no box (not rendered)`);
  return b;
}

/**
 * Every edge of `child` lies inside `container` (both must be rendered). `axis: "x"` checks only the left and right edges
 * (a child of a scrolling container may be scrolled out vertically without overflowing it).
 */
export async function expectContained(child: Locator, container: Locator, what = "child", axis: "x" | "both" = "both"): Promise<void> {
  const c = await box(child, what);
  const p = await box(container, `container of ${what}`);
  const out = {
    left: p.x - c.x,
    top: p.y - c.y,
    right: c.x + c.width - (p.x + p.width),
    bottom: c.y + c.height - (p.y + p.height),
  };
  const overflow = Object.fromEntries(
    Object.entries(out).filter(([edge, v]) => v > TOLERANCE && (axis === "both" || edge === "left" || edge === "right")),
  );
  expect(overflow, `${what} overflows its container by ${JSON.stringify(overflow)} px`).toEqual({});
}

/** `a` and `b` do not overlap. */
export async function expectNoOverlap(a: Locator, b: Locator, what = "elements"): Promise<void> {
  const x = await box(a, what);
  const y = await box(b, what);
  const overlapX = Math.min(x.x + x.width, y.x + y.width) - Math.max(x.x, y.x);
  const overlapY = Math.min(x.y + x.height, y.y + y.height) - Math.max(x.y, y.y);
  expect(overlapX > TOLERANCE && overlapY > TOLERANCE, `${what} overlap (${overlapX.toFixed(1)} x ${overlapY.toFixed(1)} px)`).toBe(false);
}

/** The text of `locator` is laid out on one line (its text's line boxes share one top). */
export async function expectSingleLine(locator: Locator, what = "text"): Promise<void> {
  const lines = await locator.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const tops = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).map((r) => r.top);
    const distinct: number[] = [];
    for (const t of tops) if (!distinct.some((d) => Math.abs(d - t) < 4)) distinct.push(t);
    return distinct.length;
  });
  expect(lines, `${what} lines`).toBe(1);
}

/** The element does not scroll sideways (its content fits its width). */
export async function expectNoSidewaysOverflow(locator: Locator, what = "element"): Promise<void> {
  const { scroll, client } = await locator.evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  expect(scroll, `${what} scrollWidth vs clientWidth`).toBeLessThanOrEqual(client);
}
