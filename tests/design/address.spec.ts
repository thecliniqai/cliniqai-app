/** `lib/ui/address.ts` (CLQ-43): the stored address (structured JSON, or a legacy string) as one line of text; never the object. */
import { describe, expect, it } from "vitest";
import { patientAddressText } from "@/lib/ui/address";

describe("patientAddressText", () => {
  it("joins the structured parts in order, skipping empty ones", () => {
    expect(patientAddressText({ line1: "40, Synthetic Park", city: "Pune", state: "Maharashtra", pincode: "411004" })).toBe(
      "40, Synthetic Park, Pune, Maharashtra, 411004",
    );
    expect(patientAddressText({ city: " Pune ", state: "", pincode: null })).toBe("Pune");
  });

  it("keeps a legacy plain-text address", () => {
    expect(patientAddressText("  12 MG Road, Pune ")).toBe("12 MG Road, Pune");
  });

  it("gives null for nothing usable", () => {
    for (const v of [null, undefined, "", "  ", {}, { line1: "" }, [], 42, { line1: 7 }]) expect(patientAddressText(v), JSON.stringify(v)).toBeNull();
  });
});
