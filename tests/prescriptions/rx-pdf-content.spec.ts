/**
 * V2-09c 09C-04 (R-12, Q-9; PWA D-7): what the prescription PDF says and where it prints. Pure renders of fixed synthetic payloads (the goldens pin the whole
 * document; these cases name each rule):
 *   - a medicine with no stored timing prints NO timing (the retired template printed "After food");
 *   - the document title and the download file name carry no patient name; the dates the document writes are the version's signature;
 *   - every date is the clinic's (ADR-016): the same bytes whatever zone the server runs in, with a signature that is the next day in the clinic's zone;
 *   - the structured exam prints (general signs, abnormal systems with findings, side and note, the normal ones in one line);
 *   - a complaint prints a duration only when it has one; the footer keeps the product line on blank paper ("Generated with The CliniQ AI", CLQ-33)
 *     and adds "Rx v{n} · Page x of y" (Q-9 ruling);
 *   - on pre-printed stationery nothing is printed inside the clinic's top and bottom margins, on any page, on A4 or A5, with the clinic's own numbers.
 */
import { afterEach, describe, expect, it } from "vitest";
import { renderPrescriptionPdf } from "@/features/prescriptions/pdf/generator";
import { buildRxContent, rxAgeText, rxFileName } from "@/features/prescriptions/pdf/content";
import { effectiveMargins } from "@/features/prescriptions/pdf/layout";
import { examPrintLines } from "@/features/consultation/exam-text";
import { clinicDateText, ymdLabel, ymdOf } from "@/lib/datetime";
import { PAGE_A4, PAGE_A5, pdfInfo, pdfPageSizes, pdfText, pdfTextLines, pdfTextPositions } from "../helpers/pdf-text";
import { basePayload, longPayload } from "../helpers/rx-pdf-fixtures";

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const text = async (over: Parameters<typeof basePayload>[0] = {}) => pdfText(await renderPrescriptionPdf(basePayload(over)));
/** The shown text as one line (a run split by the renderer reads as typed). */
const flat = (t: string) => t.replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ");

describe("no invented text", () => {
  it("a medicine with no stored timing prints no timing; a stored one prints as stored", async () => {
    const content = buildRxContent(basePayload());
    expect(content.medications.map((m) => m.timing)).toEqual(["After food", "", "With food"]);
    const onlyNull = await text({ medications: [{ medicine_name: "Plain Tablet", dosage: "1-0-1", timing: null, duration: "5 days" }] });
    expect(onlyNull).toContain("Plain Tablet");
    expect(onlyNull).not.toContain("After food");
    expect(onlyNull).not.toContain("Before food");
    expect(await text({ medications: [{ medicine_name: "Plain Tablet", dosage: "1-0-1", timing: "Before food", duration: "5 days" }] })).toContain("Before food");
  });

  it("a complaint prints a duration only when it has one, and never an invented unit", () => {
    const base = basePayload();
    const content = buildRxContent({
      ...base,
      visit: { ...base.visit, chief_complaints: [{ symptom: "Fever", duration_val: 3, duration_unit: "days" }, { symptom: "Cough" }, { symptom: "Rash", duration_val: 2 }] },
    });
    expect(content.complaints).toEqual(["Fever (3 days)", "Cough", "Rash (2)"]);
  });

  it("the footer keeps the product line on blank paper, adds the page line, and pre-printed stationery has no clinic block and no product line", async () => {
    const blank = await text();
    expect(blank).toContain("Generated with The CliniQ AI");
    expect(blank).not.toContain("ClinicOS");
    expect(blank).toContain("Rx v1 · Page 1 of 1");
    expect(blank).toContain("Synthetic Care Clinic");
    const preprinted = await text({ letterhead_mode: "preprinted_letterhead" });
    expect(preprinted).not.toContain("Generated with The CliniQ AI");
    expect(preprinted).not.toContain("Synthetic Care Clinic");
    expect(preprinted).not.toContain("MBBS, MD");
    expect(preprinted).toContain("Rx v1 · Page 1 of 1");
    // The signature block still names the doctor on stationery.
    expect(preprinted).toContain("Dr. Asha Example");
  });

  it("the amendment banner and the regenerated notice are the version's own words", async () => {
    const amended = flat(await text({ version: 2, amendment_reason: "Corrected dose", amended_at: "2026-11-21T04:00:00.000Z" }));
    expect(amended).toContain("AMENDED PRESCRIPTION (v2) · 21 Nov 2026");
    expect(amended).toContain("Reason: Corrected dose");
    expect(amended).toContain("Rx v2 · Page 1 of 1");
    expect(flat(await text({ regenerated_notice: "Regenerated copy, not the archived original" }))).toContain("Regenerated copy, not the archived original");
  });
});

describe("no patient name in the title or the file name (PWA D-7); the dates are the version's signature", () => {
  it("the document title is 'Prescription v{n}' and the file name is built from the visit date and the version", async () => {
    const payload = basePayload();
    const pdf = await renderPrescriptionPdf(payload);
    const info = pdfInfo(pdf);
    expect(info.title).toBe("Prescription v1");
    expect(info.title).not.toContain("Ravi");
    expect(info.title).not.toContain("Synthetic");
    expect(rxFileName(payload)).toBe("Prescription-2026-11-20-v1.pdf");
    expect(rxFileName(basePayload({ version: 3 }))).toBe("Prescription-2026-11-20-v3.pdf");
    expect(rxFileName(payload)).not.toMatch(/Ravi|Synthetic/);
  });

  it("the creation and modification date are the header's signature (UTC), so a signed version renders to the same bytes", async () => {
    const info = pdfInfo(await renderPrescriptionPdf(basePayload({ signed_at: "2026-11-20T10:30:00.000Z" })));
    expect(info.creationDate).toBe("D:20261120103000Z");
    expect(info.modDate).toBe("D:20261120103000Z");
    const other = pdfInfo(await renderPrescriptionPdf(basePayload({ signed_at: "2026-11-21T04:05:00.000Z" })));
    expect(other.creationDate).toBe("D:20261121040500Z");
  });
});

describe("dates are the clinic's, not the server's (ADR-016)", () => {
  // 19:00 UTC on 20 Nov is 00:30 on 21 Nov in Asia/Kolkata and still 20 Nov in UTC and in Los Angeles.
  const lateSigned = "2026-11-20T19:00:00.000Z";

  it("with the server zone set to UTC and to Los Angeles the bytes are the same and the signature date is the clinic's next day", async () => {
    process.env.TZ = "UTC";
    const inUtc = await renderPrescriptionPdf(basePayload({ signed_at: lateSigned }));
    process.env.TZ = "America/Los_Angeles";
    const inLa = await renderPrescriptionPdf(basePayload({ signed_at: lateSigned }));
    expect(Buffer.compare(inUtc, inLa)).toBe(0);
    expect(flat(pdfText(inUtc))).toContain("21 Nov 2026, 12:30 am IST");
    expect(flat(pdfText(inUtc))).not.toContain("20 Nov 2026, ");
  });

  it("another clinic zone moves the date the same way", async () => {
    expect(flat(pdfText(await renderPrescriptionPdf(basePayload({ signed_at: lateSigned, timezone: "America/Los_Angeles" }))))).toContain("20 Nov 2026, 11:00 am UTC-08:00");
  });

  it("an unsigned rendering is a draft with no signing time, and an unusable zone falls back to the default", () => {
    const draft = buildRxContent(basePayload({ signed_at: null })).signature;
    expect(draft.kind).toBe("draft");
    expect(draft.signedAt).toBeNull();
    expect(buildRxContent(basePayload({ signed_at: lateSigned, timezone: "Not/AZone" })).signature.signedAt).toBe("21 Nov 2026, 12:30 am IST");
  });
});

describe("the date text is a fixed table (the same on every runtime)", () => {
  it("ymdLabel and clinicDateText", () => {
    expect(ymdLabel("2026-01-05")).toBe("5 Jan 2026");
    expect(ymdLabel("2026-12-31")).toBe("31 Dec 2026");
    expect(clinicDateText("2026-11-20T19:00:00.000Z", "Asia/Kolkata")).toBe("21 Nov 2026");
    expect(clinicDateText("2026-11-20T19:00:00.000Z", "UTC")).toBe("20 Nov 2026");
    expect(() => ymdLabel("2026-02-30")).toThrow(RangeError);
  });
});

describe("the structured exam", () => {
  const data = {
    specialty: "general_physician",
    general_exam: { pallor: true, icterus: false, cyanosis: false, clubbing: false, lymphadenopathy: true, edema: false },
    exam: {
      template_id: "fever",
      systems: {
        gen: { abnormal: false, findings: [], side: null, note: null },
        cvs: { abnormal: false, findings: [], side: null, note: null },
        rs: { abnormal: true, findings: ["Crepts", "Wheeze"], side: "Right", note: "Mild" },
      },
    },
  };

  it("lists the general signs, each abnormal system with its findings and note, and the normal systems in one line (labels, not boilerplate)", () => {
    const lines = examPrintLines(data);
    expect(lines).toEqual({ general: "Pallor, Lymphadenopathy", abnormal: ["RS: Crepts, Wheeze (Right) · Mild"], normal: "General, CVS" });
  });

  it("an abnormal system with a side and no findings, and one with nothing chosen", () => {
    const rs = { template_id: "resp", systems: { rs: { abnormal: true, findings: ["Crepts", "Wheeze"], side: "Right", note: null }, cvs: { abnormal: true, findings: [], side: null, note: null } } };
    const out = examPrintLines({ specialty: "general_physician", exam: rs });
    expect(out?.abnormal).toEqual(["RS: Crepts, Wheeze (Right)", "CVS: Abnormal"]);
    expect(out?.normal).toBeNull();
  });

  it("nothing entered, another specialty, an unknown template or no data: no exam section", () => {
    expect(examPrintLines(null)).toBeNull();
    expect(examPrintLines({ specialty: "dental", odontogram: [] })).toBeNull();
    expect(examPrintLines({ specialty: "general_physician", exam: { template_id: "no_such_template", systems: {} } })).toBeNull();
    expect(examPrintLines({ specialty: "general_physician", general_exam: { pallor: false } })).toBeNull();
  });

  it("the PDF prints the exam lines under an Examination heading, and omits the heading when there is no exam", async () => {
    const out = flat(await text());
    expect(out).toContain("EXAMINATION");
    expect(out).toContain("General signs: Pallor");
    expect(out).toContain("RS: Crepts, Wheeze (Right) · Basal");
    expect(out).toContain("Normal: General, CVS, PA");
    const base = basePayload();
    expect(await text({ visit: { ...base.visit, exam: null } })).not.toContain("EXAMINATION");
  });
});

describe("print margins are honoured (pre-printed stationery)", () => {
  async function positions(over: Parameters<typeof basePayload>[0]) {
    const pdf = await renderPrescriptionPdf(over && over.medications && over.medications.length > 5 ? { ...longPayload(), ...over } : basePayload(over));
    return { pdf, pos: pdfTextPositions(pdf), sizes: pdfPageSizes(pdf) };
  }

  it.each([
    ["A4", { top: 114, bottom: 60 }],
    ["A4", { top: 200, bottom: 100 }],
    ["A5", { top: 90, bottom: 50 }],
    ["A5", { top: 0, bottom: 0 }],
  ] as const)("%s with margins %j: no text above the top margin or below the bottom margin on any page", async (paper, margins) => {
    const { pos, sizes } = await positions({
      paper_size: paper,
      letterhead_mode: "preprinted_letterhead",
      letterhead_margins: margins,
      medications: longPayload().medications,
      advice: longPayload().advice,
    });
    const height = paper === "A4" ? PAGE_A4.height : PAGE_A5.height;
    expect(sizes.length).toBeGreaterThanOrEqual(2);
    expect(pos.length).toBeGreaterThan(20);
    for (const p of pos) {
      expect(p.yFromTop, `${p.text} on page ${p.page}`).toBeGreaterThanOrEqual(margins.top);
      expect(p.yFromTop, `${p.text} on page ${p.page}`).toBeLessThanOrEqual(height - margins.bottom);
    }
    // The continuation line and the footer are drawn on every page after the first / every page.
    expect(pos.some((p) => p.page === 2 && p.text.includes("Rx continued"))).toBe(true);
    expect(pos.filter((p) => p.text.includes("· Page ")).length).toBe(sizes.length);
  });

  it("blank paper uses the design margins and ignores the clinic's stationery margins", async () => {
    const { pos } = await positions({ letterhead_mode: "blank_paper", letterhead_margins: { top: 250, bottom: 250 } });
    expect(Math.min(...pos.map((p) => p.yFromTop))).toBeLessThan(80);
  });

  it("margins that would leave no room are reduced to leave the prescription 220 points, and a missing or odd value falls back to the defaults", () => {
    expect(effectiveMargins({ letterhead_margins: { top: 300, bottom: 300 }, paper_size: "A5" })).toEqual({ top: 187, bottom: 187 });
    expect(effectiveMargins({ letterhead_margins: { top: 300, bottom: 300 }, paper_size: "A4" })).toEqual({ top: 300, bottom: 300 });
    expect(effectiveMargins({ letterhead_margins: null, paper_size: "A4" })).toEqual({ top: 110, bottom: 60 });
    expect(effectiveMargins({ letterhead_margins: { top: -5, bottom: 999 }, paper_size: "A4" })).toEqual({ top: 0, bottom: 300 });
  });

  it("the page size follows the version's paper (and the lines still print)", async () => {
    const a5 = await renderPrescriptionPdf(basePayload({ paper_size: "A5" }));
    expect(pdfPageSizes(a5).every((s) => s.width === PAGE_A5.width && s.height === PAGE_A5.height)).toBe(true);
    expect(pdfTextLines(a5).join("\n")).toContain("Paracetamol 650");
  });
});

describe("the printed age (09C-06a, A-9)", () => {
  // SIGNED_AT is the fixture's signature; the age is taken at that date in the clinic's zone.
  const patient = (over: Partial<ReturnType<typeof basePayload>["patient"]>) => ({ ...basePayload().patient, ...over });
  const ageSex = (over: Partial<ReturnType<typeof basePayload>["patient"]>) => buildRxContent(basePayload({ patient: patient(over) })).patient.ageSex;
  const signedYmd = () => ymdOf(basePayload().signed_at as string, "Asia/Kolkata");

  it("comes from the date of birth at the Rx date, not the age stored at registration", () => {
    const [y, m, d] = signedYmd().split("-").map(Number);
    const dob = `${y - 7}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    expect(ageSex({ age: 3, date_of_birth: dob, sex: "female" })).toBe("7y / F");
  });

  it("prints an infant in months and a newborn in days", () => {
    const [y, m] = signedYmd().split("-").map(Number);
    const eightMonths = new Date(Date.UTC(y, m - 1 - 8, 1)).toISOString().slice(0, 10);
    expect(ageSex({ age: 0, date_of_birth: eightMonths, sex: "male" })).toBe("8m / M");
    expect(rxAgeText({ age: 0, date_of_birth: "2026-11-08" }, "2026-11-20")).toBe("12d");
  });

  it("falls back to the stored age only without a date of birth, and a stored 0 is printed", () => {
    expect(ageSex({ age: 41, date_of_birth: null })).toBe("41y / M");
    expect(ageSex({ age: 0, date_of_birth: null })).toBe("under 1y / M");
    expect(ageSex({ age: null, date_of_birth: null })).toBe("M");
  });

  it("the continuation line of page 2 carries the same age", () => {
    const content = buildRxContent({ ...longPayload(), patient: patient({ age: 2, date_of_birth: "2025-03-15" }) });
    expect(content.continuation(2, 2).left).toContain("Ravi Synthetic (20m / M)");
    expect(content.continuation(1, 2).left).toBe("");
  });
});
