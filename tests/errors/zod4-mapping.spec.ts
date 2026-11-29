/**
 * V2-12A 12A-01 (P1-19, risk "zod 4 behaviour drift"): the mapped output of ten representative invalid inputs is the
 * same on zod 4 as it was on zod 3.25: the first issue's message (what the services return as `error`) and the field
 * path (what `toFieldErrors` keys on). The expected values are the zod 3 outputs (each message is one of our own fixed
 * strings; none is a zod default text). Plus the two silent zod 4 changes the migration neutralised: `.uuid()` became
 * strict RFC 9562 (the codebase uses `.guid()`, zod 3's shape rule), and an outer transform after `.optional()` no
 * longer keeps the key optional (the settings helpers end in `.optional()`).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { clinicSettingsSchema, optionalGstin, optionalIndianPhone } from "@/features/settings/schema";
import { cancelInvoiceSchema, completeAndBillSchema } from "@/features/billing/schema";
import { uploadLabDocumentSchema } from "@/features/labs/schema";
import { parseEnv, EnvConfigError } from "@/lib/env";

const SYNTHETIC_ID = "00000000-0000-0000-0000-000000000001";
const V4_ID = "4f8b2c1e-9a3d-4e5f-8b7c-1d2e3f4a5b6c";

function mapped(schema: z.ZodType, input: unknown): { message: string | undefined; path: string } {
  const r = schema.safeParse(input);
  if (r.success) return { message: undefined, path: "" };
  return { message: r.error.issues[0]?.message, path: r.error.issues[0]?.path.map(String).join(".") ?? "" };
}

const BILL_OK = { visit_id: V4_ID, patient_id: V4_ID, consultation_fee: 500, client_request_id: V4_ID };
const LAB_OK = { patient_id: V4_ID, title: "CBC", document_type: "lab_report", report_date: "2026-11-01" };

describe("zod 4: mapped error output is unchanged (10 representative inputs)", () => {
  const cases: Array<[string, z.ZodType, unknown, string, string]> = [
    ["clinic name too short", clinicSettingsSchema, { name: "A" }, "Clinic name must be at least 2 characters.", "name"],
    ["bad time zone", clinicSettingsSchema, { name: "Clinic", timezone: "Mars/Base" }, "Enter a time zone name such as Asia/Kolkata.", "timezone"],
    ["negative fee", clinicSettingsSchema, { name: "Clinic", default_consultation_fee: -1 }, "Fee cannot be negative", "default_consultation_fee"],
    ["bad GSTIN", clinicSettingsSchema, { name: "Clinic", gstin: "123" }, "Please enter a valid 15-character Indian GSTIN (e.g. 27AAPCU5050M1ZV).", "gstin"],
    ["bad doctor phone", clinicSettingsSchema, { name: "Clinic", doctor_phone: "12345" }, "Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9.", "doctor_phone"],
    ["missing consultation fee", completeAndBillSchema, { ...BILL_OK, consultation_fee: undefined }, "Enter the consultation fee.", "consultation_fee"],
    ["fee over the cap", completeAndBillSchema, { ...BILL_OK, consultation_fee: 2_000_000 }, "Consultation fee cannot be more than ₹10,00,000", "consultation_fee"],
    ["bad visit id", completeAndBillSchema, { ...BILL_OK, visit_id: "nope" }, "Invalid visit ID", "visit_id"],
    ["unknown correction reason", cancelInvoiceSchema, { invoice_id: V4_ID, reason: "whim", client_request_id: V4_ID }, "Choose a reason.", "reason"],
    ["unknown lab document type", uploadLabDocumentSchema, { ...LAB_OK, document_type: "selfie" }, "Invalid document type", "document_type"],
  ];
  it.each(cases)("%s", (_name, schema, input, message, path) => {
    expect(mapped(schema, input)).toEqual({ message, path });
  });
});

describe("zod 4: the neutralised silent changes", () => {
  it("ids keep zod 3's shape rule: a synthetic all-zero id is accepted, a malformed one refused", () => {
    expect(completeAndBillSchema.safeParse({ ...BILL_OK, visit_id: SYNTHETIC_ID }).success).toBe(true);
    expect(completeAndBillSchema.safeParse({ ...BILL_OK, visit_id: `${SYNTHETIC_ID}x` }).success).toBe(false);
  });

  it("the optional settings helpers still leave an absent key absent and normalise a present one", () => {
    expect(optionalGstin.parse(undefined)).toBeUndefined();
    expect(optionalGstin.parse("")).toBeNull();
    expect(optionalGstin.parse(" 27aapcu5050m1zv ")).toBe("27AAPCU5050M1ZV");
    expect(optionalIndianPhone.parse(undefined)).toBeUndefined();
    expect(optionalIndianPhone.parse("98765 43210")).toBe("+919876543210");
    const parsed = clinicSettingsSchema.parse({ name: "Clinic" });
    expect("gstin" in parsed && parsed.gstin !== undefined).toBe(false);
  });

  it("env shape errors stay value-free (the zod 4 error map)", () => {
    let caught: unknown;
    try {
      parseEnv({ APP_ENV: "development", MESSAGING_PROVIDER: "carrier-pigeon-secret-value" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EnvConfigError);
    const text = (caught as EnvConfigError).issues.join("\n");
    expect(text).toMatch(/MESSAGING_PROVIDER: must be one of /);
    expect(text).not.toContain("carrier-pigeon-secret-value");
  });
});
