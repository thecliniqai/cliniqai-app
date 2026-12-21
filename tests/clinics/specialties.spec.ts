/**
 * CLQ-18 Parts 1-2 (plan CLQ-15-17-18 §3.3): the speciality catalogue, the settings schemas' keys-only rule, the doctor-level gate (D3) and the
 * consult template filter `templatesFor` (Part 2). Pure code, no database.
 */
import { describe, expect, it } from "vitest";
import {
  DOCTOR_SPECIALTY_KEYS,
  SPECIALTIES,
  SPECIALTY_KEYS,
  doctorSpecialtyAllowed,
  normaliseEnabled,
  specialtyLabel,
} from "@/features/clinics/specialties";
import { clinicSettingsSchema, staffEditSchema, userProfileSchema } from "@/features/settings/schema";
import { EXAM_TEMPLATES, templatesFor } from "@/features/consultation/exam-templates";

const ids = (list: readonly { id: string }[]) => list.map((t) => t.id);
const clinicInput = (specialties: unknown) => ({ name: "Synthetic Clinic", specialties, timezone: "Asia/Kolkata" });

describe("the speciality catalogue", () => {
  it("lists the six keys with their labels, general physician first", () => {
    expect(SPECIALTY_KEYS).toEqual(["general_physician", "dental", "obgyn", "pediatrics", "dermatology", "orthopedics"]);
    expect(SPECIALTIES.map((s) => s.label)).toEqual(["General Physician", "Dental", "Gynaecology/Obstetrics", "Pediatrics", "Dermatology", "Orthopedics"]);
    expect(specialtyLabel("obgyn")).toBe("Gynaecology/Obstetrics");
  });

  it("normalises the released list: unknown values dropped, general physician always in it", () => {
    expect(normaliseEnabled(["dental", "cardiology", 7])).toEqual(["general_physician", "dental"]);
    expect(normaliseEnabled(null)).toEqual(["general_physician"]);
    expect(normaliseEnabled(["general_physician", "dental"])).toEqual(["general_physician", "dental"]);
  });
});

describe("clinic settings: specialities are catalogue keys only", () => {
  it("accepts keys", () => {
    const parsed = clinicSettingsSchema.safeParse(clinicInput(["general_physician", "dental"]));
    expect(parsed.success).toBe(true);
  });

  it.each([
    ["a display label", ["General Physician"]],
    ["an unknown key", ["cardiology"]],
    ["a repeated key", ["general_physician", "general_physician"]],
  ])("refuses %s", (_name, value) => {
    const parsed = clinicSettingsSchema.safeParse(clinicInput(value));
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues[0]?.path[0]).toBe("specialties");
  });
});

describe("doctor-level speciality (D3: UI and server, no trigger)", () => {
  const released = ["general_physician"];

  it("a newly chosen speciality must be released", () => {
    expect(doctorSpecialtyAllowed("dental", "general_physician", released)).toBe(false);
    expect(doctorSpecialtyAllowed("dental", "general_physician", ["general_physician", "dental"])).toBe(true);
  });

  it("the stored speciality is kept even when it is not released", () => {
    expect(doctorSpecialtyAllowed("pediatrics", "pediatrics", released)).toBe(true);
  });

  it("a released clinic speciality that has no doctor tool (obgyn) is not a doctor speciality", () => {
    expect(DOCTOR_SPECIALTY_KEYS).not.toContain("obgyn");
    expect(doctorSpecialtyAllowed("obgyn", "general_physician", ["general_physician", "obgyn"])).toBe(false);
  });

  it("the profile and staff schemas default to general physician", () => {
    expect(userProfileSchema.parse({ full_name: "Synthetic Doctor" }).default_specialty).toBe("general_physician");
    const staff = staffEditSchema.parse({ membership_id: "6d5c4b3a-2f1e-4d0c-9b8a-7f6e5d4c3b2a", full_name: "Synthetic Doctor", role: "doctor" });
    expect(staff.default_specialty).toBe("general_physician");
  });
});

describe("templatesFor (Part 2): the consult template tiles of a clinic", () => {
  it("a general physician clinic sees the four GP templates only", () => {
    expect(ids(templatesFor(["general_physician"], null))).toEqual(["fever", "gp", "resp", "abd"]);
  });

  it("no specialities reads as general physician (D5)", () => {
    expect(ids(templatesFor([], ""))).toEqual(["fever", "gp", "resp", "abd"]);
  });

  it("a saved Dental visit keeps its tile in a GP clinic (4 + dental, catalogue order)", () => {
    expect(ids(templatesFor(["general_physician"], "dental"))).toEqual(["fever", "gp", "resp", "abd", "dental"]);
  });

  it("once Dental is a clinic speciality its tile is offered", () => {
    expect(ids(templatesFor(["general_physician", "dental"], "gp"))).toEqual(["fever", "gp", "resp", "abd", "dental"]);
  });

  it("a dental-only clinic sees Dental (and the visit's current GP template)", () => {
    expect(ids(templatesFor(["dental"], null))).toEqual(["dental"]);
    expect(ids(templatesFor(["dental"], "fever"))).toEqual(["fever", "dental"]);
  });

  it("every specialty a template names is a catalogue key", () => {
    for (const t of EXAM_TEMPLATES) expect(SPECIALTY_KEYS).toContain(t.specialty ?? "general_physician");
  });
});
