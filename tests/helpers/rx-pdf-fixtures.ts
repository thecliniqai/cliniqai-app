/**
 * Fixed synthetic payloads for the prescription PDF specs (V2-09c 09C-04): the golden files, the content checks and the print view all render these. Every
 * name, number and date is made up; the visit and prescription ids are constants so a render is reproducible byte for byte.
 */
import { crc32, deflateSync } from "node:zlib";
import type { PrescriptionPdfPayload } from "@/features/prescriptions/pdf/types";

const SIGNED_AT = "2026-11-20T10:30:00.000Z"; // 16:00 on 20 Nov 2026 in Asia/Kolkata, 05:30 on 20 Nov in Pacific/Honolulu... (the clinic's zone decides the date)

export function basePayload(over: Partial<PrescriptionPdfPayload> = {}): PrescriptionPdfPayload {
  return {
    tenant_id: "00000000-0000-4000-8000-0000000000a1",
    visit_id: "11111111-2222-4333-8444-555555555555",
    prescription_id: "66666666-7777-4888-8999-aaaaaaaaaaaa",
    version: 1,
    letterhead_mode: "blank_paper",
    paper_size: "A4",
    letterhead_margins: { top: 114, bottom: 60 },
    timezone: "Asia/Kolkata",
    signed_at: SIGNED_AT,
    clinic: {
      name: "Synthetic Care Clinic",
      address: "12 Example Road, Sample Nagar",
      phone: "+91 90000 00000",
      registration_number: "SYN-1234",
      clinical_establishment_reg_no: "CEA-SYN-001",
      state_medical_council_reg_no: null,
      gstin: null,
      drug_license_no: null,
    },
    doctor: { name: "Asha Example", qualifications: "MBBS, MD", medical_council_reg_no: "SMC-0001" },
    patient: { full_name: "Ravi Synthetic", age: 41, sex: "male", phone: "+91 90000 11111", address: null, abha_id: null, uhid: "AB12CD34" },
    visit: {
      visit_date: "2026-11-20",
      vitals: { systolic: 124, diastolic: 82, pulse: 76, temperature: 99.1, spo2: 98, weight: 72, height: 172 },
      chief_complaints: [
        { symptom: "Fever", duration_val: 3, duration_unit: "days" },
        { symptom: "Cough" },
      ],
      clinical_notes: "Synthetic note.",
      specialty: "general_physician",
      exam: { general: "Pallor", abnormal: ["RS: Crepts, Wheeze (Right) · Basal"], normal: "General, CVS, PA" },
    },
    diagnoses: [{ diagnosis_name: "Viral fever", icd11_code: "MG26" }, { diagnosis_name: "Acute bronchitis" }],
    medications: [
      { medicine_name: "Paracetamol 650", generic_name: "Paracetamol", dose_form: "Tablet", dosage: "1-0-1", timing: "After food", duration: "5 days" },
      { medicine_name: "Cetirizine 10", dosage: "0-0-1", timing: null, duration: "5 days", special_instructions: "May cause drowsiness" },
      { medicine_name: "Ambroxol syrup", dose_form: "Syrup", dosage: "SOS", timing: "With food", duration: "Continue" },
    ],
    investigations_advised: ["CBC", "Chest X-ray"],
    advice: ["Plenty of fluids", "Steam inhalation twice a day"],
    follow_up_date: "2026-11-27",
    ...over,
  };
}

/** Twenty-four lines with notes: the Rx runs onto a second page (the continuation line and the page numbers). */
export function longPayload(): PrescriptionPdfPayload {
  return basePayload({
    medications: Array.from({ length: 24 }, (_, i) => ({
      medicine_name: `Synthetic Medicine ${String(i + 1).padStart(2, "0")}`,
      generic_name: i % 3 === 0 ? `Syntheticol ${i + 1}` : null,
      dose_form: i % 2 === 0 ? "Tablet" : null,
      dosage: i % 2 === 0 ? "1-0-1" : "0-0-1",
      timing: i % 4 === 0 ? null : "After food",
      duration: `${3 + (i % 5)} days`,
      special_instructions: i % 5 === 0 ? "Take with a full glass of water" : null,
    })),
    advice: Array.from({ length: 6 }, (_, i) => `Synthetic advice line number ${i + 1} that is long enough to be a real sentence for the printed page.`),
  });
}

/**
 * CLQ-33: the stress prescription (15 medicines with long names, generics, notes and free-text doses; long complaints, exam, diagnoses,
 * investigations and advice). Synthetic: made-up patient, doctor and clinic; the medicine names are common brands as a doctor would write them.
 */
export const STRESS_MEDICATIONS: PrescriptionPdfPayload["medications"] = [
  { medicine_name: "Augmentin 625 Duo", dose_form: "Tablet", generic_name: "Amoxicillin 500 mg + Clavulanic acid 125 mg", dosage: "1-0-1", timing: "After food", duration: "5 days", special_instructions: "Complete the full course even if the fever settles earlier" },
  { medicine_name: "Dolo 650", dose_form: "Tablet", generic_name: "Paracetamol 650 mg", dosage: "1-1-1", timing: "After food", duration: "3 days", special_instructions: "Only if temperature is above 100°F; keep 6 hours apart" },
  { medicine_name: "Betadine Gargle 2%", dose_form: "Gargle", generic_name: "Povidone-iodine 2% w/v", dosage: "Gargle 3 times a day", timing: null, duration: "5 days" },
  { medicine_name: "Pan 40", dose_form: "Tablet", generic_name: "Pantoprazole 40 mg", dosage: "1-0-0", timing: "Before food", duration: "5 days" },
  { medicine_name: "Levocet M", dose_form: "Tablet", generic_name: "Levocetirizine 5 mg + Montelukast 10 mg", dosage: "0-0-1", timing: "After food", duration: "5 days", special_instructions: "May cause drowsiness; avoid driving" },
  { medicine_name: "Benadryl DR Cough Formula Sugar-Free Paediatric and Adult Syrup", dose_form: "Syrup", generic_name: "Dextromethorphan hydrobromide 10 mg + Chlorpheniramine maleate 2 mg per 5 ml", dosage: "0-0-10 ml", timing: "After food", duration: "5 days" },
  { medicine_name: "Becosules", dose_form: "Capsule", generic_name: "Vitamin B-complex with Vitamin C", dosage: "1-0-0", timing: "After food", duration: "15 days" },
  { medicine_name: "Otrivin 0.1%", dose_form: "Nasal spray", generic_name: "Xylometazoline 0.1%", dosage: "1-0-1", timing: null, duration: "5 days", special_instructions: "2 sprays in each nostril; not more than 5 days" },
  { medicine_name: "Electral", dose_form: "Sachet", generic_name: "Oral rehydration salts (WHO formula)", dosage: "1 sachet in 1 litre water, sip through the day", timing: null, duration: "3 days" },
  { medicine_name: "Montair LC Kid", dose_form: "Tablet", generic_name: "Montelukast 4 mg + Levocetirizine 2.5 mg", dosage: "0-0-½", timing: "After food", duration: "7 days" },
  { medicine_name: "Azithral 500", dose_form: "Tablet", generic_name: "Azithromycin 500 mg", dosage: "1-0-0-0", timing: "Before food", duration: "3 days", special_instructions: "Take one hour before breakfast" },
  { medicine_name: "Ascoril LS", dose_form: "Syrup", generic_name: "Ambroxol 30 mg + Levosalbutamol 1 mg + Guaiphenesin 50 mg per 5 ml", dosage: "5 ml-5 ml-5 ml", timing: "After food", duration: "5 days" },
  { medicine_name: "Shelcal 500", dose_form: "Tablet", generic_name: "Calcium carbonate 1250 mg + Vitamin D3 250 IU", dosage: "0-1-0", timing: "After food", duration: "30 days" },
  { medicine_name: "Combiflam", dose_form: "Tablet", generic_name: "Ibuprofen 400 mg + Paracetamol 325 mg", dosage: "SOS", timing: "After food", duration: "As needed", special_instructions: "For body ache only; not more than 3 tablets in a day; avoid on an empty stomach" },
  { medicine_name: "Nasivion Saline Nasal Drops", dose_form: "Drops", generic_name: "Sodium chloride 0.65% w/v", dosage: "2 drops each nostril 4 times a day", timing: null, duration: "7 days" },
];

export function stressPayload(over: Partial<PrescriptionPdfPayload> = {}): PrescriptionPdfPayload {
  const base = basePayload();
  return basePayload({
    clinic: { ...base.clinic, name: "Synthetic Care Multispeciality Clinic", address: "Shop 4, Example Plaza, 12 Sample Road, Example Nagar, Pune 411038", state_medical_council_reg_no: "SMC-CL-0042" },
    doctor: { name: "Asha Example", qualifications: "MBBS, MD (General Medicine), DNB, Fellowship in Infectious Diseases", medical_council_reg_no: "SMC 2014/05/1234" },
    visit: {
      ...base.visit,
      chief_complaints: [
        { symptom: "Fever with chills and rigors, worse in the evenings", duration_val: 4, duration_unit: "days" },
        { symptom: "Sore throat and pain while swallowing", duration_val: 3, duration_unit: "days" },
        { symptom: "Dry cough, worse at night", duration_val: 1, duration_unit: "week" },
        { symptom: "Body ache", duration_val: 4, duration_unit: "days" },
        { symptom: "Headache", duration_val: 2, duration_unit: "days" },
        { symptom: "Running nose and sneezing", duration_val: 5, duration_unit: "days" },
        { symptom: "Loss of appetite", duration_val: 3, duration_unit: "days" },
        { symptom: "Mild breathlessness on climbing stairs", duration_val: 2, duration_unit: "days" },
        { symptom: "Ear pain on the right side", duration_val: 1, duration_unit: "day" },
      ],
      exam: {
        general: "Febrile, Pallor, Lymphadenopathy",
        abnormal: [
          "Throat: congested pharynx, enlarged tonsils (grade II) with exudate · Right more than left",
          "Neck: tender submandibular lymph nodes (Bilateral)",
          "RS: Crepts, Wheeze (Right) · Basal, clears partly on coughing",
          "ENT: Right tympanic membrane congested, no discharge",
        ],
        normal: "CVS, CNS, Abdomen",
      },
    },
    diagnoses: [
      { diagnosis_name: "Acute tonsillitis", icd11_code: "CA03" },
      { diagnosis_name: "Fever of other or unknown origin", icd11_code: "MG26" },
      { diagnosis_name: "Acute bronchitis due to unspecified infectious agent", icd11_code: "CA42" },
      { diagnosis_name: "Acute otitis media, right ear", icd11_code: "AB00" },
      { diagnosis_name: "Allergic rhinitis, seasonal, with nasal congestion and sneezing" },
      { diagnosis_name: "Mild dehydration", icd11_code: "5C70.0" },
    ],
    medications: STRESS_MEDICATIONS,
    investigations_advised: [
      "CBC with ESR", "CRP (C-reactive protein)", "Throat swab culture and sensitivity", "Chest X-ray PA view", "Dengue NS1 antigen and IgM",
      "Malaria parasite (smear and rapid antigen)", "Widal test", "Urine routine and microscopy", "Serum electrolytes (Na, K, Cl)", "Liver function tests", "Blood sugar (random)",
    ],
    advice: [
      "Warm saline gargles 3–4 times a day",
      "Drink 2–3 litres of fluids daily, including ORS, coconut water and soups",
      "Soft, non-spicy food; avoid cold drinks and ice cream until the throat settles",
      "Steam inhalation twice a day for 10 minutes",
      "Rest at home for at least 3 days; avoid crowded places and wear a mask",
      "Check temperature every 6 hours and write it down with the time",
      "Do not take any antibiotic other than the one prescribed",
      "Keep the right ear dry; no ear buds or oil in the ear",
      "Come back earlier if the fever lasts beyond 3 days, breathing becomes difficult, or there is a rash, bleeding or severe vomiting",
      "Bring all the test reports at the follow-up visit",
      "Sleep with the head slightly raised if the cough is worse at night",
    ],
    follow_up_date: "2026-11-27",
    ...over,
  });
}

/** A well-formed RGBA PNG of `width` x `height` (a dark band on a transparent ground; CRCs correct), for logos and signature images. */
export function syntheticPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * (1 + width * 4) + 1 + x * 4;
      const ink = y > height / 4 && y < (3 * height) / 4;
      raw.set(ink ? [20, 60, 120, 255] : [0, 0, 0, 0], i);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const pngDataUri = (bytes: Buffer): string => `data:image/png;base64,${bytes.toString("base64")}`;
