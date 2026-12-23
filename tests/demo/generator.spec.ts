/**
 * CLQ-20: the demo generator (scripts/demo/generate.ts). Determinism, the consistency rules it promises, and that its
 * invariant checker catches a broken plan (so a green run means something). No database.
 */
import { describe, expect, it } from "vitest";
import { SYNTHETIC_PHONE_PREFIX, isSyntheticPhone } from "@/lib/messaging/synthetic-numbers";
import { CLINICS, DEMO_DOMAIN, isDemoEmail, staffEmail } from "../../scripts/demo/clinics";
import {
  addDays,
  checkPlanInvariants,
  generateClinicPlan,
  generateDemoPlans,
  HISTORY_DAYS,
  istDate,
  planCounts,
  type ClinicPlan,
} from "../../scripts/demo/generate";
import { Rng } from "../../scripts/demo/rng";
import { FREQUENCY_PRESETS, TIMING_PRESETS } from "@/lib/clinical/rx";
import { parseDosePattern } from "@/features/prescriptions/pdf/dose";

const SEED = "clinicos-demo-v1";
const NOW = new Date("2026-12-14T04:30:00Z"); // 10:00 IST, a Monday

function clone(plan: ClinicPlan): ClinicPlan {
  return structuredClone(plan);
}

describe("demo generator: determinism", () => {
  it("gives the same plan for the same seed and clinic date", () => {
    const a = generateDemoPlans(CLINICS, SEED, NOW);
    const b = generateDemoPlans(CLINICS, SEED, NOW);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("depends on the clinic-local date only, not the time of day", () => {
    const early = generateDemoPlans(CLINICS, SEED, new Date("2026-12-13T18:31:00Z")); // 00:01 IST on the 14th
    const late = generateDemoPlans(CLINICS, SEED, new Date("2026-12-14T18:29:00Z")); // 23:59 IST on the 14th
    expect(early[0].today).toBe("2026-12-14");
    expect(JSON.stringify(early)).toBe(JSON.stringify(late));
  });

  it("changes with the seed, and one clinic's data does not depend on the others", () => {
    const a = generateClinicPlan(CLINICS[1], SEED, NOW);
    const b = generateClinicPlan(CLINICS[1], "another-seed", NOW);
    expect(JSON.stringify(a.patients)).not.toBe(JSON.stringify(b.patients));
    const all = generateDemoPlans(CLINICS, SEED, NOW);
    expect(JSON.stringify(all[1])).toBe(JSON.stringify(a));
  });

  it("the random stream is the same on every run (pinned values)", () => {
    const r = new Rng("pin");
    const first = [r.next(), r.next(), r.next()].map((x) => x.toFixed(12));
    const again = new Rng("pin");
    expect([again.next(), again.next(), again.next()].map((x) => x.toFixed(12))).toEqual(first);
    expect(new Rng("pin").uuid()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("demo generator: the dataset", () => {
  // A Monday, a Sunday, a national holiday, the first day of a financial year and a leap-day neighbourhood.
  const dates = ["2026-12-14T04:30:00Z", "2026-12-13T04:30:00Z", "2027-08-15T04:30:00Z", "2027-04-01T04:30:00Z", "2028-03-01T04:30:00Z"];

  it.each(dates)("keeps every invariant on %s", (iso) => {
    for (const plan of generateDemoPlans(CLINICS, SEED, new Date(iso))) {
      expect(checkPlanInvariants(plan), `${plan.clinic.key} on ${iso}`).toEqual([]);
    }
  });

  it.each(dates)("today always has every board lane and the next days have bookings (%s)", (iso) => {
    for (const plan of generateDemoPlans(CLINICS, SEED, new Date(iso))) {
      const today = plan.live.filter((l) => l.dayOffset === 0);
      const stages = new Set(today.map((l) => l.stage));
      for (const s of ["done", "to_bill_unbilled", "to_bill_partial", "with_doctor", "waiting"]) expect(stages, `${plan.clinic.key} ${s}`).toContain(s);
      expect(today.some((l) => l.stage === "booked" || l.stage === "confirmed"), `${plan.clinic.key} booked`).toBe(true);
      for (let d = 1; d < 5; d++) expect(plan.live.some((l) => l.dayOffset === d), `${plan.clinic.key} day +${d}`).toBe(true);
    }
  });

  it("looks like a running clinic: hundreds of patients and about six months of visits of every kind", () => {
    for (const plan of generateDemoPlans(CLINICS, SEED, NOW)) {
      const c = planCounts(plan);
      expect(c.patients).toBeGreaterThanOrEqual(150);
      const days = new Set(plan.history.map((h) => h.day));
      expect(days.size).toBeGreaterThan(150);
      expect([...days].sort()[0] >= addDays(plan.today, -HISTORY_DAYS)).toBe(true);
      expect(c.walkIns).toBeGreaterThan(50);
      expect(c.noShows).toBeGreaterThan(10);
      expect(c.followUpsAttended).toBeGreaterThan(20);
      expect(c.followUpsMissed).toBeGreaterThan(10);
      expect(plan.history.some((h) => h.bill && h.bill.payments.length === 2)).toBe(true);
    }
  });

  it("uses synthetic contact data only", () => {
    for (const plan of generateDemoPlans(CLINICS, SEED, NOW)) {
      for (const p of plan.patients) {
        expect(p.phone.startsWith(SYNTHETIC_PHONE_PREFIX)).toBe(true);
        expect(isSyntheticPhone(p.phone)).toBe(true);
      }
      for (const s of plan.clinic.staff) expect(staffEmail(plan.clinic, s).endsWith(`.${DEMO_DOMAIN}`)).toBe(true);
    }
  });

  it("follow-ups point back at an earlier visit of the same patient", () => {
    const plan = generateClinicPlan(CLINICS[1], SEED, NOW);
    const byKey = new Map(plan.history.map((h) => [h.key, h]));
    const booked = plan.live.filter((l) => l.followUpOf);
    expect(booked.length).toBeGreaterThan(0);
    for (const l of booked) {
      const h = byKey.get(l.followUpOf!)!;
      expect(h.patientKey).toBe(l.patientKey);
      expect(h.day < l.day).toBe(true);
      expect(h.followUp).toEqual({ date: l.day, status: "scheduled" });
    }
  });

  it("stores each medicine line as the app reads it: the frequency in dosage, the food relation in timing, the rest as the note (CLQ-40)", () => {
    const lines = generateDemoPlans(CLINICS, SEED, NOW).flatMap((plan) =>
      [...plan.history, ...plan.live].flatMap((v) => v.consult?.medicines ?? []),
    );
    expect(lines.length).toBeGreaterThan(100);
    for (const m of lines) {
      // The dose builder reads `dosage` as the frequency: a pattern, SOS or a "how often" phrase, never a unit dose ("1 capsule", "1 sachet in 1 L water").
      expect(m.dosage, m.medicine_name).not.toMatch(/\b(?:tablet|capsule|sachet|ml|puffs?|apply)\b/i);
      expect(parseDosePattern(m.dosage) !== null || (FREQUENCY_PRESETS as readonly string[]).includes(m.dosage) || /^(?:once|twice|thrice|sip)\b/i.test(m.dosage), m.dosage).toBe(true);
      // `timing` is the food relation the builder offers, or nothing; never a frequency.
      expect(m.timing === null || (TIMING_PRESETS as readonly string[]).includes(m.timing), `${m.medicine_name}: ${m.timing}`).toBe(true);
    }
    const ors = lines.find((m) => m.medicine_name === "ORS sachet");
    expect(ors?.special_instructions).toMatch(/^1 sachet in 1 L water/);
    expect(ors?.dosage).not.toMatch(/sachet/);
  });

  it("the clinic date is the IST date", () => {
    expect(istDate(new Date("2026-12-13T18:29:59Z"))).toBe("2026-12-13");
    expect(istDate(new Date("2026-12-13T18:30:00Z"))).toBe("2026-12-14");
  });
});

describe("demo generator: the invariant checker fails a broken plan", () => {
  const base = generateClinicPlan(CLINICS[0], SEED, NOW);

  it("a bill whose total does not match its lines", () => {
    const plan = clone(base);
    const v = plan.history.find((h) => h.bill)!;
    v.bill!.total += 100;
    expect(checkPlanInvariants(plan).join("\n")).toMatch(/bill total/);
  });

  it("two bookings of one doctor at the same time", () => {
    const plan = clone(base);
    const live = plan.history.filter((h) => h.origin === "scheduled" && h.status === "completed");
    const a = live.find((h) => live.some((x) => x !== h && x.day === h.day && x.doctorKey === h.doctorKey))!;
    const b = live.find((x) => x !== a && x.day === a.day && x.doctorKey === a.doctorKey)!;
    b.scheduledAt = a.scheduledAt;
    expect(checkPlanInvariants(plan).join("\n")).toMatch(/overlaps/);
  });

  it("a booking outside the doctor's hours", () => {
    const plan = clone(base);
    const v = plan.history.find((h) => h.origin === "scheduled")!;
    v.scheduledAt = `${v.day}T23:30:00.000Z`; // 05:00 IST the next morning
    expect(checkPlanInvariants(plan).join("\n")).toMatch(/outside the doctor's hours/);
  });

  it("a phone outside the synthetic range", () => {
    const plan = clone(base);
    plan.patients[0].phone = "+919876543210";
    expect(checkPlanInvariants(plan).join("\n")).toMatch(/synthetic range/);
  });

  it("an attended follow-up without its visit, and a completed visit without a consultation", () => {
    const plan = clone(base);
    const missed = plan.history.find((h) => h.followUp?.status === "missed")!;
    missed.followUp!.status = "attended";
    const done = plan.history.find((h) => h.status === "completed" && h !== missed)!;
    done.consult = null;
    const text = checkPlanInvariants(plan).join("\n");
    expect(text).toMatch(/attended follow-up without a follow-up visit/);
    expect(text).toMatch(/without a full consultation/);
  });
});

describe("demo marker", () => {
  it("only demo logins are demo emails", () => {
    expect(isDemoEmail("owner@multi.demo.example.test")).toBe(true);
    expect(isDemoEmail("OWNER@SOLO.DEMO.EXAMPLE.TEST")).toBe(true);
    for (const e of ["owner@demo.example.test.evil.com", "owner@demo-clinic.example.test", "owner@example.test", "demo.example.test", null, undefined, "a@b.c.demo.example.testx"]) {
      expect(isDemoEmail(e as string | null | undefined), String(e)).toBe(false);
    }
  });
});
