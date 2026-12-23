/**
 * CLQ-40: never "Dr. Dr" on a document or message. The shared rule (`lib/doctor-name.ts`) and the documents that print a doctor's name with it: the
 * prescription (letterhead and signature, PDF and print), the receipt, and the staff directory labels. Synthetic names only.
 */
import { describe, expect, it } from "vitest";
import { formatDoctorName, stripDoctorPrefix, withDoctorPrefix } from "@/lib/doctor-name";
import { buildRxContent } from "@/features/prescriptions/pdf/content";
import { renderPrescriptionPdf } from "@/features/prescriptions/pdf/generator";
import { buildReceiptContent } from "@/features/billing/pdf/receipt-content";
import type { ReceiptPdfPayload } from "@/features/billing/pdf/receipt-document";
import { formatDoctorDisplayName, formatStaffDisplayName } from "@/features/staff/formatters";
import { doctorLabel } from "@/lib/session/use-bootstrap";
import { pdfText } from "../helpers/pdf-text";
import { basePayload } from "../helpers/rx-pdf-fixtures";

const TITLED = ["Dr Sameer Kulkarni", "Dr. Sameer Kulkarni", "dr. sameer kulkarni", "DR SAMEER KULKARNI", "Dr.Sameer Kulkarni", "  Dr.  Sameer Kulkarni  ", "Doctor Sameer Kulkarni", "Dr. Dr Sameer Kulkarni"];

describe("withDoctorPrefix (message parameters)", () => {
  it("prefixes a plain name once", () => {
    expect(withDoctorPrefix("Sameer Kulkarni")).toBe("Dr. Sameer Kulkarni");
    expect(withDoctorPrefix("  Sameer Kulkarni ")).toBe("Dr. Sameer Kulkarni");
  });

  it.each(TITLED)("never doubles the title of %j", (name) => {
    const out = withDoctorPrefix(name);
    expect(out).toMatch(/^Dr\. /);
    expect(out.toLowerCase()).toBe("dr. sameer kulkarni");
    expect(out).not.toMatch(/^Dr\.\s*(?:dr\b|doctor\s)/i);
  });

  it("keeps names that only start with the letters Dr or Doctor", () => {
    expect(withDoctorPrefix("Drew Synth")).toBe("Dr. Drew Synth");
    expect(withDoctorPrefix("Doctorow Synth")).toBe("Dr. Doctorow Synth");
    expect(stripDoctorPrefix("Drishti Synth")).toBe("Drishti Synth");
  });

  it("keeps the unnamed fallbacks and an empty name as they are", () => {
    expect(withDoctorPrefix("Doctor")).toBe("Doctor");
    expect(withDoctorPrefix("your doctor")).toBe("your doctor");
    expect(withDoctorPrefix("")).toBe("");
    expect(withDoctorPrefix("   ")).toBe("");
  });
});

describe("formatDoctorName (screens and documents)", () => {
  it("prefixes a plain name once", () => {
    expect(formatDoctorName("Sameer Kulkarni")).toBe("Dr. Sameer Kulkarni");
    expect(formatDoctorName("  Sameer Kulkarni ")).toBe("Dr. Sameer Kulkarni");
  });

  it.each(["Dr Sameer Kulkarni", "Dr. Sameer Kulkarni", "dr. sameer kulkarni", "DR SAMEER KULKARNI", "Dr.Sameer Kulkarni", "Doctor Sameer Kulkarni"])(
    "keeps a titled name as stored: %j",
    (name) => {
      expect(formatDoctorName(`  ${name} `)).toBe(name);
    },
  );

  it("prefixes names that only start with the letters Dr or Doctor; keeps fallbacks and empty names", () => {
    expect(formatDoctorName("Drew Synth")).toBe("Dr. Drew Synth");
    expect(formatDoctorName("Doctorow Synth")).toBe("Dr. Doctorow Synth");
    expect(formatDoctorName("Doctor")).toBe("Doctor");
    expect(formatDoctorName("")).toBe("");
    expect(formatDoctorName(null)).toBe("");
  });
});

describe("the prescription prints the doctor once", () => {
  it("letterhead and signature carry one Dr. whether the stored name has it or not", () => {
    for (const [name, printed] of [
      ["Sameer Kulkarni", "Dr. Sameer Kulkarni"],
      ["Dr Sameer Kulkarni", "Dr Sameer Kulkarni"],
      ["Dr. Sameer Kulkarni", "Dr. Sameer Kulkarni"],
    ]) {
      const base = basePayload();
      const content = buildRxContent({ ...base, doctor: { ...base.doctor, name } });
      expect(content.letterhead?.doctorName, name).toBe(printed);
      expect(content.signature.doctor, name).toBe(printed);
    }
  });

  it("the PDF never reads 'Dr. Dr'", async () => {
    const base = basePayload();
    const text = await pdfText(await renderPrescriptionPdf({ ...base, doctor: { ...base.doctor, name: "Dr Sameer Kulkarni" } }));
    expect(text).toContain("Dr Sameer Kulkarni");
    expect(text).not.toMatch(/Dr\.?\s*Dr/i);
  });
});

describe("the receipt and the directory labels", () => {
  const receipt = (name: string) =>
    buildReceiptContent({
      tenant_id: "c1450000-0000-4000-8000-00000000000a",
      invoice_id: "c1450000-0000-4000-8000-000000003001",
      invoice_number: "INV/2026-27/00007",
      receipt_number: "REC-INV/2026-27/00007",
      date: "2026-06-10T04:30:00.000Z",
      clinic: { name: "Synthetic Receipt Clinic", address: null, phone: null, registration_number: null, gstin: null, timezone: "Asia/Kolkata" },
      patient: { full_name: "Synthetic Receipt Patient", age: 40, sex: "F", phone: "+919000014601", uhid: null },
      doctor: { name, qualifications: null },
      items: [{ id: "i1", description: "OPD Consultation Fee", item_type: "consultation", unit_price: 650, quantity: 1, total_price: 650 }],
      subtotal: 650,
      discount: 0,
      tax: 0,
      total_amount: 650,
      payments: [],
      refunds: [],
      total_paid: 0,
      balance_due: 650,
      status: "unpaid",
    } as unknown as ReceiptPdfPayload);

  it("the receipt's Doctor line has one Dr.", () => {
    for (const [name, printed] of [
      ["Sameer Kulkarni", "Dr. Sameer Kulkarni"],
      ["Dr Sameer Kulkarni", "Dr Sameer Kulkarni"],
      ["Doctor Sameer Kulkarni", "Doctor Sameer Kulkarni"],
    ]) {
      expect(receipt(name).meta.right.find(([k]) => k === "Doctor")?.[1], name).toBe(printed);
    }
  });

  it("the doctor pickers and the staff directory label with one Dr.", () => {
    expect(formatDoctorDisplayName("Dr Sameer Kulkarni")).toBe("Dr Sameer Kulkarni");
    expect(formatDoctorDisplayName("Sameer Kulkarni")).toBe("Dr. Sameer Kulkarni");
    expect(formatStaffDisplayName("Doctor Sameer Kulkarni", ["doctor"])).toBe("Doctor Sameer Kulkarni");
    expect(formatStaffDisplayName("Sameer Kulkarni", ["doctor"])).toBe("Dr. Sameer Kulkarni");
    expect(formatStaffDisplayName("Sameer Kulkarni", ["receptionist"])).toBe("Sameer Kulkarni");
    expect(doctorLabel("Dr.Sameer Kulkarni", "general_medicine")).toBe("Dr.Sameer Kulkarni (general medicine)");
    expect(doctorLabel("Sameer Kulkarni", null)).toBe("Dr. Sameer Kulkarni");
  });
});
