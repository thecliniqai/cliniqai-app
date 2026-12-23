/**
 * Forward-fix 2026-12-14 (WhatsApp template parameters): the positional mapper fits the doctor's name to each approved
 * template text (whatsapp-templates.json, unchanged): a position written "Dr. {{n}}" gets the bare name, so a display
 * name that already carries "Dr." never prints "Dr. Dr."; a doctor position without that prefix in the text
 * (appointment_reminder "with {{5}}") gets the prefixed name. Asserted on the rendered body of every template.
 */
import { describe, expect, it } from "vitest";
import { WHATSAPP_TEMPLATES } from "@/lib/messaging/templates";
import {
  buildPositionalComponents,
  DOCTOR_PREFIXED_POSITIONS,
  stripDoctorPrefix,
  withDoctorPrefix,
} from "@/lib/messaging/templates/mapping";

function render(templateId: string, params: Record<string, string>): string {
  const body = WHATSAPP_TEMPLATES.find((t) => t.template_name === templateId)?.components.find((c) => c.type === "BODY")?.text;
  if (!body) throw new Error(`no template ${templateId}`);
  const components = buildPositionalComponents(templateId, params);
  return body.replace(/\{\{(\d+)\}\}/g, (_m, n: string) => components[`body_${n}`]?.value ?? `<missing ${n}>`);
}

const NAMES = {
  patient_name: "Rahul Synth",
  clinic_name: "Synth Care Clinic",
  date_time: "3 Dec 2026, 10:30 am",
  new_date_time: "4 Dec 2026, 2:00 pm",
  reason: "Schedule conflict",
  document_title: "CBC",
  specialist_name: "Synthetic Specialist",
  invoice_number: "INV-SYN-1",
  amount: "500",
  appointment_date: "3 Dec 2026",
  child_name: "Asha Synth",
  vaccine_name: "MMR",
  due_date: "5 Dec 2026",
  balance_amount: "200",
};

describe("doctor name fitted to every approved template text", () => {
  it("reads the 'Dr. {{n}}' positions from the submitted template text", () => {
    const withPrefix = Object.entries(DOCTOR_PREFIXED_POSITIONS)
      .filter(([, set]) => set.size > 0)
      .map(([name, set]) => `${name}:${[...set].join(",")}`)
      .sort();
    expect(withPrefix).toEqual([
      "appointment_booked:2",
      "appointment_rescheduled:2",
      "consultation_documents:2",
      "follow_up_due:2",
      "prescription_ready:2",
      "referral_letter_issued:2",
    ]);
  });

  it.each([
    ["appointment_booked", "your appointment with Dr. Aditi Rao at Synth Care Clinic is confirmed for 3 Dec 2026, 10:30 am."],
    ["appointment_rescheduled", "your appointment with Dr. Aditi Rao at Synth Care Clinic has been rescheduled to 4 Dec 2026, 2:00 pm."],
    ["prescription_ready", "your digital prescription from Dr. Aditi Rao at Synth Care Clinic is now ready."],
    ["referral_letter_issued", "Dr. Aditi Rao has referred you to Synthetic Specialist for specialized consultation."],
    ["consultation_documents", "thank you for consulting Dr. Aditi Rao at Synth Care Clinic. Your visit total is INR 500 (Invoice #INV-SYN-1)."],
    ["follow_up_due", "follow-up visit with Dr. Aditi Rao at Synth Care Clinic."],
    ["appointment_reminder", "your appointment at Synth Care Clinic on 3 Dec 2026 at 10:30 am with Dr. Aditi Rao."],
  ])("%s prints the doctor once, whether the value carries 'Dr.' or not", (templateId, expected) => {
    for (const doctor of ["Dr. Aditi Rao", "Aditi Rao", "dr Aditi Rao", "Dr.Aditi Rao", "Dr. Dr. Aditi Rao"]) {
      // The reminder's time parameter (appointment_time) is also an alias of the booking's date_time: only its own.
      const extra: Record<string, string> = templateId === "appointment_reminder" ? { appointment_time: "10:30 am" } : {};
      const text = render(templateId, { ...NAMES, ...extra, doctor_name: doctor });
      expect(text, doctor).toContain(expected);
      expect(text, doctor).not.toMatch(/Dr\.\s*Dr\.?/i);
    }
  });

  it("a name that only starts with the letters Dr is never cut", () => {
    expect(render("prescription_ready", { ...NAMES, doctor_name: "Drew Synth" })).toContain("from Dr. Drew Synth at");
    expect(stripDoctorPrefix("Drew Synth")).toBe("Drew Synth");
    expect(withDoctorPrefix("Drew Synth")).toBe("Dr. Drew Synth");
  });

  it("CLQ-40: a name stored with 'Doctor ' prints one Dr. too", () => {
    expect(withDoctorPrefix("Doctor Aditi Rao")).toBe("Dr. Aditi Rao");
    expect(render("prescription_ready", { ...NAMES, doctor_name: "Dr. Doctor Aditi Rao" })).toContain("from Dr. Aditi Rao at");
  });

  it("the unnamed fallback 'Doctor' is not prefixed where the text has no 'Dr.'", () => {
    expect(withDoctorPrefix("Doctor")).toBe("Doctor");
    expect(render("appointment_reminder", { ...NAMES, appointment_time: "10:30 am", doctor_name: "Doctor" })).toContain("with Doctor.");
    // private.produce_appointment_reminders queues "your doctor" for an unnamed doctor.
    expect(render("appointment_reminder", { ...NAMES, appointment_time: "10:30 am", doctor_name: "your doctor" })).toContain("with your doctor.");
  });
});
