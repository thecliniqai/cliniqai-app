/**
 * CLQ-13 B1 review fix: the Today "Finish setup" list's "Hide" is kept per clinic on a device. The stored value holds 8-hex hashes of the
 * clinic ids (never an id: PWA_STRATEGY D-3), so hiding one clinic's list leaves another clinic's list visible on the same device.
 */
import { describe, expect, it } from "vitest";
import { clinicMark, isHiddenFor, withHidden } from "@/components/today/finish-setup-pref";

const A = "0b8f2a8e-1111-4c1d-9a51-000000000001";
const B = "0b8f2a8e-1111-4c1d-9a51-000000000002";

describe("finish-setup hide preference (per clinic)", () => {
  it("stores a short hash, never the clinic id", () => {
    const value = withHidden(null, A);
    expect(value).toMatch(/^[0-9a-f]{8}$/);
    expect(value).not.toContain(A);
    expect(value).toBe(clinicMark(A));
  });

  it("hiding clinic A does not hide clinic B; hiding B as well keeps both", () => {
    const afterA = withHidden(null, A);
    expect(isHiddenFor(afterA, A)).toBe(true);
    expect(isHiddenFor(afterA, B)).toBe(false);
    const afterB = withHidden(afterA, B);
    expect(isHiddenFor(afterB, A)).toBe(true);
    expect(isHiddenFor(afterB, B)).toBe(true);
    expect(withHidden(afterB, A).split(",")).toHaveLength(2);
  });

  it("nothing stored, or the first build's device-wide \"1\", hides no clinic", () => {
    expect(isHiddenFor(null, A)).toBe(false);
    expect(isHiddenFor("1", A)).toBe(false);
    expect(withHidden("1", A)).toBe(clinicMark(A));
  });

  it("keeps at most 20 clinics, dropping the oldest", () => {
    let value: string | null = null;
    const ids = Array.from({ length: 25 }, (_, i) => `0b8f2a8e-1111-4c1d-9a51-${String(i).padStart(12, "0")}`);
    for (const id of ids) value = withHidden(value, id);
    expect(value!.split(",")).toHaveLength(20);
    expect(isHiddenFor(value, ids[0])).toBe(false);
    expect(isHiddenFor(value, ids[24])).toBe(true);
  });
});
