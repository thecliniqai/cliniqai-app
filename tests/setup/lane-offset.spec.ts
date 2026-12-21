/**
 * V2-12A forward-fix: a parallel local lane shifts every port with CLINICOS_LANE_PORT_OFFSET; unset keeps the defaults.
 */
import { describe, expect, it } from "vitest";
import { lanePortOffset } from "./test-env";

describe("lanePortOffset", () => {
  it("is 0 when unset or empty (the default ports)", () => {
    expect(lanePortOffset({})).toBe(0);
    expect(lanePortOffset({ CLINICOS_LANE_PORT_OFFSET: "" })).toBe(0);
  });

  it("accepts a multiple of 100 up to 9000", () => {
    expect(lanePortOffset({ CLINICOS_LANE_PORT_OFFSET: "1000" })).toBe(1000);
    expect(lanePortOffset({ CLINICOS_LANE_PORT_OFFSET: "9000" })).toBe(9000);
  });

  it.each(["50", "-100", "9100", "abc", "1000.5"])("refuses %s", (value) => {
    expect(() => lanePortOffset({ CLINICOS_LANE_PORT_OFFSET: value })).toThrow(/multiple of 100/);
  });
});
