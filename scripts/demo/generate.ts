/**
 * CLQ-20: the demo data generator. Pure: (clinic spec, seed, now) -> a plan of patients, ~6 months of history and the
 * live window (today and the next four days). The same seed and the same clinic-local date give the same plan on every
 * machine; nothing here reads the clock, the network or the environment. `load.ts` writes a plan to a database.
 *
 * Time: every clinic is in Asia/Kolkata (UTC+05:30, no daylight saving), so local times are built as ISO strings with a
 * fixed `+05:30` offset. History covers the 182 days before today; national holidays (26 Jan, 1 May, 15 Aug, 2 Oct,
 * 25 Dec) are closed in the history only, so the live window is never empty.
 *
 * Consistency rules the plan keeps (and `checkPlanInvariants` proves):
 *   - every completed visit has a diagnosis, notes, a prescription and a bill; the bill's total is its items minus the
 *     discount, and the payments never exceed it;
 *   - a scheduled visit sits inside its doctor's shifts on a slot of the clinic's grid, and no two live (not cancelled,
 *     not no-show) scheduled visits of one doctor overlap (the `visits_no_double_booking` constraint);
 *   - a follow-up belongs to an earlier completed visit of the same patient and doctor; an attended one is matched by a
 *     later completed follow-up visit on its date; a missed one has none; a future one is booked in the live window;
 *   - a patient is registered before (or at) their first visit; every phone is in the synthetic range and every email
 *     in a reserved `.test` domain.
 */
import { SYNTHETIC_PHONE_PREFIX } from "../../lib/messaging/synthetic-numbers";
import { CONDITIONS, FEMALE_FIRST, FOLLOW_UP_REASON, LANGUAGES, MALE_FIRST, PAYMENT_METHODS, SOCIETIES, STREETS, SURNAMES, type Condition } from "./catalog";
import { WEEKDAYS, type ClinicSpec, type Shift, type StaffSpec } from "./clinics";
import { Rng } from "./rng";

export const HISTORY_DAYS = 182;
export const LIVE_DAYS = 5; // today + 4
export const IST_OFFSET = "+05:30";
const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const HOLIDAYS = new Set(["01-26", "05-01", "08-15", "10-02", "12-25"]);

export type LiveStage = "done" | "to_bill_unbilled" | "to_bill_partial" | "with_doctor" | "waiting" | "confirmed" | "booked";

export interface PatientPlan {
  key: number;
  fullName: string;
  sex: "male" | "female";
  dateOfBirth: string;
  phone: string;
  address: { line1: string; city: string; state: string; pincode: string };
  preferredLanguage: "en" | "mr";
  allergies: string[] | null;
  chronicConditions: string[];
  chronicKey: string | null;
  remindersConsent: boolean;
  preferredDoctor: string;
  /** Registration time (ISO); null for a patient first registered in the live window (through the booking command). */
  registeredAt: string | null;
  /** Registered by the live booking/walk-in command rather than beforehand. */
  registersLive: boolean;
}

export interface ConsultPlan {
  conditionKey: string;
  complaints: { symptom: string; duration_val: number; duration_unit: "days" | "weeks" | "months" }[];
  vitals: Record<string, number | string>;
  notes: string;
  advice: string[];
  investigations: string[];
  diagnosis: string;
  isChronic: boolean;
  /** Rows as `prescription_items` stores them: `dosage` is the frequency, `timing` the food relation, `special_instructions` the note (CLQ-40). */
  medicines: { medicine_name: string; generic_name: string; dose_form: string; dosage: string; timing: string | null; duration: string; special_instructions: string | null }[];
  /** Follow-up advised: the clinic-local date. */
  followUpDate: string | null;
}

export interface BillPlan {
  items: { item_type: "consultation" | "procedure"; description: string; unit_price: number; quantity: number }[];
  discount: number;
  total: number;
  /** Payments in order; the first is taken with the bill. Their sum is the total unless the bill is left part-paid. */
  payments: { amount: number; method: "cash" | "upi" | "card" }[];
}

export interface HistoryVisit {
  key: string;
  patientKey: number;
  doctorKey: string;
  day: string;
  origin: "scheduled" | "walk_in";
  scheduledAt: string | null;
  createdAt: string;
  durationMinutes: number;
  status: "completed" | "no_show" | "cancelled";
  reason: string | null;
  isFollowUp: boolean;
  tokenNumber: number | null;
  arrivedAt: string | null;
  calledAt: string | null;
  completedAt: string | null;
  consult: ConsultPlan | null;
  bill: BillPlan | null;
  /** The follow-up this visit's consultation advised (status as of today). */
  followUp: { date: string; status: "attended" | "missed" | "scheduled" } | null;
}

export interface LiveVisit {
  key: string;
  patientKey: number;
  doctorKey: string;
  day: string;
  dayOffset: number;
  origin: "scheduled" | "walk_in";
  scheduledAt: string | null;
  durationMinutes: number;
  stage: LiveStage;
  reason: string | null;
  isFollowUp: boolean;
  /** The history visit whose follow-up this booking keeps. */
  followUpOf: string | null;
  /** A booked visit of today that the loader marks no-show when its time has already passed. */
  noShowIfPast: boolean;
  consult: ConsultPlan | null;
  bill: BillPlan | null;
}

export interface ClinicPlan {
  clinic: ClinicSpec;
  seed: string;
  today: string;
  patients: PatientPlan[];
  history: HistoryVisit[];
  live: LiveVisit[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Dates (clinic-local, IST)
// ---------------------------------------------------------------------------------------------------------------------

/** The clinic-local (IST) date of an instant, "YYYY-MM-DD". */
export function istDate(now: Date): string {
  return new Date(now.getTime() + IST_MS).toISOString().slice(0, 10);
}

export function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function weekday(ymd: string): (typeof WEEKDAYS)[number] {
  return WEEKDAYS[new Date(`${ymd}T00:00:00Z`).getUTCDay()];
}

/** "YYYY-MM-DD" + minutes after local midnight -> ISO instant with the IST offset. */
export function istAt(ymd: string, minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return new Date(`${ymd}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00${IST_OFFSET}`).toISOString();
}

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function shiftsOn(staff: StaffSpec, ymd: string): Shift[] {
  return staff.hours?.[weekday(ymd)] ?? [];
}

export function isHoliday(ymd: string): boolean {
  return HOLIDAYS.has(ymd.slice(5));
}

function age(dob: string, today: string): number {
  const [y, m, d] = dob.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------------------------------------------------
// Patients
// ---------------------------------------------------------------------------------------------------------------------

function makePatients(rng: Rng, clinic: ClinicSpec, today: string, doctors: StaffSpec[]): PatientPlan[] {
  const patients: PatientPlan[] = [];
  const households = Math.min(100, Math.ceil(clinic.patients / 3));
  let key = 0;
  // Households share a surname, an address and one phone (the synthetic range has 100 numbers; a family phone is usual).
  for (let h = 0; h < households && patients.length < clinic.patients; h++) {
    const surname = rng.pick(SURNAMES);
    const loc = rng.pick(clinic.localities);
    const phone = `${SYNTHETIC_PHONE_PREFIX}${String(h).padStart(2, "0")}`;
    const line1 = `${rng.int(1, 40)}, ${rng.pick(SOCIETIES)}, ${rng.pick(STREETS)}, ${loc.area}`;
    const remaining = clinic.patients - patients.length;
    const housesLeft = households - h;
    const size = Math.max(1, Math.min(remaining, Math.round(remaining / housesLeft) + rng.int(-1, 1)));
    for (let i = 0; i < size; i++) {
      const isChild = i >= 2 && rng.chance(0.7);
      const sex: "male" | "female" = i === 0 ? (rng.chance(0.5) ? "male" : "female") : rng.chance(0.5) ? "male" : "female";
      const years = isChild ? rng.int(2, 17) : rng.int(22, 78);
      const dob = `${Number(today.slice(0, 4)) - years - 1}-${String(rng.int(1, 12)).padStart(2, "0")}-${String(rng.int(1, 28)).padStart(2, "0")}`;
      const first = sex === "male" ? rng.pick(MALE_FIRST) : rng.pick(FEMALE_FIRST);
      const a = age(dob, today);
      const chronicRoll = !isChild && a >= 38 ? rng.weighted<string | null>([[null, 62], ["htn", 16], ["dm", 15], ["asthma", 7]]) : null;
      const allergyRoll = rng.next();
      patients.push({
        key: key++,
        fullName: `${first} ${surname}`,
        sex,
        dateOfBirth: dob,
        phone,
        address: { line1, city: clinic.city, state: clinic.state, pincode: loc.pincode },
        preferredLanguage: rng.weighted(LANGUAGES),
        allergies: allergyRoll < 0.55 ? null : allergyRoll < 0.92 ? [] : [rng.pick(["Penicillin", "Sulfa drugs", "Dust"])],
        chronicConditions: chronicRoll === "htn" ? ["Hypertension"] : chronicRoll === "dm" ? ["Type 2 diabetes"] : chronicRoll === "asthma" ? ["Asthma"] : [],
        chronicKey: chronicRoll,
        remindersConsent: rng.chance(0.8),
        preferredDoctor: rng.pick(doctors).key,
        registeredAt: null,
        registersLive: false,
      });
    }
  }
  return patients;
}

// ---------------------------------------------------------------------------------------------------------------------
// Consultations and bills
// ---------------------------------------------------------------------------------------------------------------------

function vitalsFor(rng: Rng, c: Condition, p: PatientPlan, today: string): Record<string, number | string> {
  const a = age(p.dateOfBirth, today);
  const child = a < 14;
  const v: Record<string, number | string> = {};
  const sys = c.vitals?.bpHigh ? rng.int(132, 158) : rng.int(108, 132);
  if (!child) {
    v.systolic = sys;
    v.diastolic = Math.min(sys - 25, c.vitals?.bpHigh ? rng.int(84, 98) : rng.int(68, 84));
  }
  v.pulse = rng.int(child ? 84 : 66, child ? 112 : 96);
  v.temperature = c.vitals?.fever ? round2(rng.int(990, 1022) / 10) : round2(rng.int(975, 988) / 10);
  v.spo2 = c.vitals?.lowSpo2 ? rng.int(93, 96) : rng.int(97, 99);
  v.weight = child ? rng.int(12, 45) : rng.int(48, 92);
  if (c.vitals?.sugarHigh) {
    v.sugar = rng.int(130, 230);
    v.sugar_type = "random";
  }
  return v;
}

function consultFor(rng: Rng, c: Condition, p: PatientPlan, day: string, today: string, isFollowUp: boolean): ConsultPlan {
  const complaints = (isFollowUp ? [{ symptom: `Review of ${c.diagnosis.toLowerCase()}`, days: [1, 1] as [number, number], unit: "days" as const }] : c.complaints).map((cc) => ({
    symptom: cc.symptom,
    duration_val: rng.int(cc.days[0], cc.days[1]),
    duration_unit: cc.unit ?? ("days" as const),
  }));
  const penicillin = (p.allergies ?? []).includes("Penicillin");
  const meds = c.medicines.filter((m) => !(penicillin && /amoxicillin/i.test(m.generic)));
  const chosen = meds.length > 2 ? rng.sample(meds, rng.int(2, meds.length)) : meds;
  const followUp = c.followUp && rng.chance(isFollowUp ? c.followUp.p * 0.6 : c.followUp.p) ? addDays(day, c.followUp.days) : null;
  return {
    conditionKey: c.key,
    complaints,
    vitals: vitalsFor(rng, c, p, today),
    notes: isFollowUp ? `Follow-up visit. ${rng.pick(c.notes)}` : rng.pick(c.notes),
    advice: rng.sample(c.advice, Math.min(c.advice.length, rng.int(1, 2))),
    investigations: c.investigations && rng.chance(0.4) ? rng.sample(c.investigations, rng.int(1, Math.min(2, c.investigations.length))) : [],
    diagnosis: c.diagnosis,
    isChronic: !!c.chronic,
    medicines: chosen.map((m) => ({
      medicine_name: m.name, generic_name: m.generic, dose_form: m.form, dosage: m.frequency, timing: m.timing, duration: m.duration, special_instructions: m.instruction,
    })),
    followUpDate: followUp,
  };
}

function billFor(rng: Rng, clinic: ClinicSpec, c: Condition, p: PatientPlan, isFollowUp: boolean, today: string): BillPlan {
  const items: BillPlan["items"] = [
    {
      item_type: "consultation",
      description: isFollowUp ? "Follow-up consultation" : "Consultation",
      unit_price: isFollowUp ? clinic.followUpFee : clinic.consultationFee,
      quantity: 1,
    },
  ];
  if (c.procedure && rng.chance(c.procedure.p)) items.push({ item_type: "procedure", description: c.procedure.description, unit_price: c.procedure.price, quantity: 1 });
  const subtotal = items.reduce((s, i) => s + round2(i.unit_price * i.quantity), 0);
  const discount = age(p.dateOfBirth, today) >= 65 && rng.chance(0.5) ? 50 : 0;
  const total = round2(subtotal - discount);
  const method = rng.weighted(PAYMENT_METHODS);
  return { items, discount, total, payments: [{ amount: total, method }] };
}

function conditionFor(rng: Rng, p: PatientPlan): Condition {
  if (p.chronicKey && rng.chance(0.55)) return CONDITIONS.find((c) => c.key === p.chronicKey)!;
  return rng.weighted(CONDITIONS.filter((c) => !c.chronic).map((c) => [c, c.weight] as const));
}

// ---------------------------------------------------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------------------------------------------------

interface Want {
  patientKey: number;
  doctorKey: string;
  isFollowUp: boolean;
  followUpOf: string | null;
  condition: Condition | null;
  forceScheduled: boolean;
}

interface Placed extends Want {
  origin: "scheduled" | "walk_in";
  startMin: number;
  durationMinutes: number;
}

/** Places a day's wanted visits for one doctor on the slot grid (scheduled) or at an arrival time (walk-ins). */
function placeDay(rng: Rng, clinic: ClinicSpec, doctor: StaffSpec, day: string, wants: Want[], walkInShare: number): Placed[] {
  const shifts = shiftsOn(doctor, day);
  const slots: number[] = [];
  for (const s of shifts) for (let t = toMinutes(s.start); t + clinic.slotMinutes <= toMinutes(s.end); t += clinic.slotMinutes) slots.push(t);
  const free = rng.sample(slots, slots.length);
  const placed: Placed[] = [];
  for (const w of wants) {
    const scheduled = (w.forceScheduled || !rng.chance(walkInShare)) && free.length > 0;
    if (scheduled) {
      placed.push({ ...w, origin: "scheduled", startMin: free.pop()!, durationMinutes: clinic.slotMinutes });
    } else {
      const s = rng.pick(shifts);
      placed.push({ ...w, origin: "walk_in", startMin: rng.int(toMinutes(s.start), toMinutes(s.end) - 10), durationMinutes: clinic.slotMinutes });
    }
  }
  return placed.sort((a, b) => a.startMin - b.startMin || a.patientKey - b.patientKey);
}

function capacity(rng: Rng, clinic: ClinicSpec, doctor: StaffSpec, day: string): number {
  const mins = (d: string) => shiftsOn(doctor, d).reduce((s, sh) => s + toMinutes(sh.end) - toMinutes(sh.start), 0);
  const full = Math.max(1, mins("2026-01-05")); // a Monday: the doctor's full day
  const [lo, hi] = clinic.visitsPerDoctorDay;
  return Math.max(1, Math.round((rng.int(lo, hi) * mins(day)) / full));
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------------------------------------------------

export function consultingStaff(clinic: ClinicSpec): StaffSpec[] {
  return clinic.staff.filter((s) => s.consults);
}

export function generateClinicPlan(clinic: ClinicSpec, seed: string, now: Date): ClinicPlan {
  const rng = new Rng(`${seed}:${clinic.key}`);
  const today = istDate(now);
  const doctors = consultingStaff(clinic);
  const patients = makePatients(rng.fork("patients"), clinic, today, doctors);
  const prng = rng.fork("days");

  // First visits: 88% of patients start in the history (spread over it), the rest are registered in the live window.
  const histDays: string[] = [];
  for (let d = HISTORY_DAYS; d >= 1; d--) {
    const day = addDays(today, -d);
    if (!isHoliday(day)) histDays.push(day);
  }
  const firstDay = new Map<number, string>();
  const liveNew: number[] = [];
  for (const p of patients) {
    if (prng.chance(0.88)) firstDay.set(p.key, histDays[Math.floor(Math.pow(prng.next(), 1.15) * histDays.length)]);
    else liveNew.push(p.key);
  }
  const newcomersOn = new Map<string, number[]>();
  for (const [k, d] of firstDay) newcomersOn.set(d, [...(newcomersOn.get(d) ?? []), k]);

  const history: HistoryVisit[] = [];
  const registered: number[] = [];
  const lastVisit = new Map<number, string>();
  const dueFollowUps = new Map<string, { visit: HistoryVisit; patientKey: number; doctorKey: string; condition: Condition }[]>();
  let seq = 0;

  for (const day of histDays) {
    const wants: Want[] = [];
    const todayKeys = new Set<number>();
    // 1. Follow-ups due today: three in four come back.
    for (const f of dueFollowUps.get(day) ?? []) {
      if (todayKeys.has(f.patientKey)) continue; // the patient's other follow-up visit today covers this one
      if (prng.chance(0.75)) {
        wants.push({ patientKey: f.patientKey, doctorKey: f.doctorKey, isFollowUp: true, followUpOf: f.visit.key, condition: f.condition, forceScheduled: prng.chance(0.6) });
        todayKeys.add(f.patientKey);
      } else {
        f.visit.followUp = { date: day, status: "missed" };
      }
    }
    // 2. New patients whose first visit is today.
    for (const k of newcomersOn.get(day) ?? []) {
      const p = patients[k];
      p.registeredAt = istAt(day, toMinutes(shiftsOn(doctors[0], day)[0]?.start ?? "09:00") - prng.int(5, 30));
      registered.push(k);
      if (!todayKeys.has(k)) {
        wants.push({ patientKey: k, doctorKey: p.preferredDoctor, isFollowUp: false, followUpOf: null, condition: null, forceScheduled: false });
        todayKeys.add(k);
      }
    }
    // 3. Returning patients fill each doctor's capacity.
    for (const doc of doctors) {
      const cap = capacity(prng, clinic, doc, day);
      let have = wants.filter((w) => w.doctorKey === doc.key).length;
      let guard = 0;
      while (have < cap && registered.length > todayKeys.size && guard++ < 50) {
        const k = prng.pick(registered);
        if (todayKeys.has(k)) continue;
        const p = patients[k];
        if (doctors.length > 1 && p.preferredDoctor !== doc.key && prng.chance(0.7)) continue;
        const last = lastVisit.get(k);
        if (last && Date.parse(day) - Date.parse(last) < 10 * DAY_MS) continue;
        wants.push({ patientKey: k, doctorKey: doc.key, isFollowUp: false, followUpOf: null, condition: null, forceScheduled: false });
        todayKeys.add(k);
        have++;
      }
    }

    for (const doc of doctors) {
      const mine = wants.filter((w) => w.doctorKey === doc.key);
      if (mine.length === 0) continue;
      const placed = placeDay(prng, clinic, doc, day, mine, clinic.walkInShare);
      let doctorFree = 0;
      for (const v of placed) {
        const p = patients[v.patientKey];
        const key = `${clinic.key}-h${String(++seq).padStart(5, "0")}`;
        const roll = prng.next();
        const status: HistoryVisit["status"] =
          v.origin === "scheduled" ? (roll < 0.07 ? "no_show" : roll < 0.1 ? "cancelled" : "completed") : roll < 0.01 ? "cancelled" : "completed";
        const scheduledAt = v.origin === "scheduled" ? istAt(day, v.startMin) : null;
        const arrivedMin = v.origin === "scheduled" ? v.startMin - prng.int(0, 10) : v.startMin;
        const createdAt =
          v.origin === "scheduled"
            ? new Date(Date.parse(istAt(day, v.startMin)) - prng.int(2, 72) * 3_600_000).toISOString()
            : istAt(day, arrivedMin);
        const visit: HistoryVisit = {
          key,
          patientKey: v.patientKey,
          doctorKey: v.doctorKey,
          day,
          origin: v.origin,
          scheduledAt,
          createdAt: p.registeredAt && Date.parse(createdAt) < Date.parse(p.registeredAt) ? p.registeredAt : createdAt,
          durationMinutes: v.durationMinutes,
          status,
          reason: v.isFollowUp ? FOLLOW_UP_REASON : null,
          isFollowUp: v.isFollowUp,
          tokenNumber: null,
          arrivedAt: null,
          calledAt: null,
          completedAt: null,
          consult: null,
          bill: null,
          followUp: null,
        };
        if (status === "completed") {
          const start = Math.max(arrivedMin + prng.int(2, 15), doctorFree);
          const end = start + prng.int(6, 14);
          doctorFree = end;
          visit.arrivedAt = istAt(day, arrivedMin);
          visit.calledAt = istAt(day, start);
          visit.completedAt = istAt(day, end);
          const condition = v.condition ?? conditionFor(prng, p);
          visit.consult = consultFor(prng, condition, p, day, today, v.isFollowUp);
          visit.bill = billFor(prng, clinic, condition, p, v.isFollowUp, today);
          const r = prng.next();
          if (r < 0.02) {
            // Part-paid: a balance is still due.
            visit.bill.payments = [{ amount: round2(Math.max(50, visit.bill.total - clinic.followUpFee)), method: visit.bill.payments[0].method }];
            if (visit.bill.payments[0].amount >= visit.bill.total) visit.bill.payments[0].amount = round2(visit.bill.total / 2);
          } else if (r < 0.05 && visit.bill.total >= 200) {
            // Split payment: cash and UPI.
            const first = round2(Math.floor(visit.bill.total / 2 / 10) * 10);
            visit.bill.payments = [{ amount: first, method: "cash" }, { amount: round2(visit.bill.total - first), method: "upi" }];
          }
          lastVisit.set(v.patientKey, day);
          if (visit.consult.followUpDate) {
            let fd = visit.consult.followUpDate;
            while (isHoliday(fd) && fd < today) fd = addDays(fd, 1);
            visit.consult.followUpDate = fd;
            if (fd >= today) {
              visit.followUp = { date: fd, status: "scheduled" };
            } else {
              visit.followUp = { date: fd, status: "missed" }; // until the follow-up visit happens
              dueFollowUps.set(fd, [...(dueFollowUps.get(fd) ?? []), { visit, patientKey: v.patientKey, doctorKey: v.doctorKey, condition }]);
            }
          }
        } else if (status === "cancelled" && v.origin === "walk_in") {
          visit.arrivedAt = istAt(day, arrivedMin);
        }
        history.push(visit);
      }
    }
    // Follow-ups whose visit happened today are attended.
    for (const h of history) {
      if (h.day === day && h.isFollowUp && h.status === "completed") {
        for (const f of dueFollowUps.get(day) ?? []) {
          if (f.patientKey === h.patientKey && f.doctorKey === h.doctorKey) f.visit.followUp = { date: day, status: "attended" };
        }
      }
    }
  }

  // Tokens: per clinic-local day, in arrival order, for every visit that reached the queue.
  const byDay = new Map<string, HistoryVisit[]>();
  for (const h of history) if (h.arrivedAt) byDay.set(h.day, [...(byDay.get(h.day) ?? []), h]);
  for (const list of byDay.values()) {
    list.sort((a, b) => Date.parse(a.arrivedAt!) - Date.parse(b.arrivedAt!) || a.key.localeCompare(b.key));
    list.forEach((h, i) => (h.tokenNumber = i + 1));
  }

  // Patients never seen in the history and not new in the live window: registered on a random history day.
  for (const p of patients) {
    if (!p.registeredAt && !liveNew.includes(p.key)) p.registeredAt = istAt(prng.pick(histDays), toMinutes("11:00"));
  }

  const live = planLive(rng.fork("live"), clinic, today, patients, history, liveNew, doctors);
  for (const k of liveNew) {
    if (live.some((v) => v.patientKey === k)) patients[k].registersLive = true;
    else patients[k].registeredAt = istAt(addDays(today, -1), toMinutes("12:00"));
  }
  return { clinic, seed, today, patients, history, live };
}

function planLive(rng: Rng, clinic: ClinicSpec, today: string, patients: PatientPlan[], history: HistoryVisit[], liveNew: number[], doctors: StaffSpec[]): LiveVisit[] {
  const live: LiveVisit[] = [];
  const seen = new Set(history.filter((h) => h.status === "completed").map((h) => h.patientKey));
  const returning = [...seen];
  const newQueue = [...liveNew];
  let seq = 0;
  for (let offset = 0; offset < LIVE_DAYS; offset++) {
    const day = addDays(today, offset);
    const dayKeys = new Set<number>();
    const wants: Want[] = [];
    for (const h of history) {
      if (h.followUp?.status === "scheduled" && h.followUp.date === day && !dayKeys.has(h.patientKey)) {
        wants.push({ patientKey: h.patientKey, doctorKey: h.doctorKey, isFollowUp: true, followUpOf: h.key, condition: CONDITIONS.find((c) => c.key === h.consult!.conditionKey)!, forceScheduled: true });
        dayKeys.add(h.patientKey);
      }
    }
    for (const doc of doctors) {
      const fill = offset === 0 ? 1.3 : 0.4 + rng.next() * 0.25;
      // Today is busy whatever the weekday (at least 12 visits per doctor, so every lane has someone and bookings remain).
      const cap = offset === 0 ? Math.max(12, Math.round(capacity(rng, clinic, doc, day) * fill)) : Math.max(2, Math.round(capacity(rng, clinic, doc, day) * fill));
      let have = wants.filter((w) => w.doctorKey === doc.key).length;
      let guard = 0;
      while (have < cap && guard++ < 200) {
        const fresh = newQueue.length > 0 && rng.chance(offset === 0 ? 0.2 : 0.15);
        const k = fresh ? newQueue.shift()! : rng.pick(returning);
        if (dayKeys.has(k)) continue;
        wants.push({ patientKey: k, doctorKey: doc.key, isFollowUp: false, followUpOf: null, condition: null, forceScheduled: offset > 0 });
        dayKeys.add(k);
        have++;
      }
    }
    for (const doc of doctors) {
      const mine = wants.filter((w) => w.doctorKey === doc.key);
      // Today keeps a few walk-ins; the coming days are bookings only.
      // Everything is placed on the slot grid; some of today's arrivals then become walk-ins (they have no appointment time).
      const placed = placeDay(rng, clinic, doc, day, mine, 0);
      const n = placed.length;
      const done = Math.round(n * 0.35);
      const toBill = Math.max(2, Math.round(n * 0.12));
      placed.forEach((v, i) => {
        let stage: LiveStage;
        if (offset > 0) stage = rng.chance(0.35) ? "confirmed" : "booked";
        else if (i < done) stage = "done";
        else if (i < done + toBill) stage = (i - done) % 2 === 0 ? "to_bill_unbilled" : "to_bill_partial";
        else if (i === done + toBill) stage = "with_doctor";
        else if (i <= done + toBill + 2) stage = "waiting";
        else stage = rng.chance(0.4) ? "confirmed" : "booked";
        // Today: the earliest visits are done, then to bill, one with the doctor, a short queue, the rest booked. A walk-in exists
        // only once the patient has arrived, so a walk-in that would still be "booked" is not part of the day.
        if (v.origin === "walk_in" && (stage === "booked" || stage === "confirmed")) return;
        if (offset === 0 && v.origin === "scheduled" && !v.isFollowUp && stage !== "booked" && stage !== "confirmed" && rng.chance(Math.min(0.35, clinic.walkInShare))) {
          v.origin = "walk_in";
        }
        const p = patients[v.patientKey];
        const condition = v.condition ?? conditionFor(rng, p);
        const consult = stage === "booked" || stage === "confirmed" ? null : consultFor(rng, condition, p, day, today, v.isFollowUp);
        const bill = stage === "done" || stage === "to_bill_partial" ? billFor(rng, clinic, condition, p, v.isFollowUp, today) : null;
        if (bill && stage === "to_bill_partial") bill.payments = [{ amount: round2(Math.max(50, Math.floor(bill.total / 2 / 10) * 10)), method: bill.payments[0].method }];
        live.push({
          key: `${clinic.key}-l${String(++seq).padStart(4, "0")}`,
          patientKey: v.patientKey,
          doctorKey: v.doctorKey,
          day,
          dayOffset: offset,
          origin: v.origin,
          scheduledAt: v.origin === "scheduled" ? istAt(day, v.startMin) : null,
          durationMinutes: v.durationMinutes,
          stage,
          reason: v.isFollowUp ? FOLLOW_UP_REASON : null,
          isFollowUp: v.isFollowUp,
          followUpOf: v.followUpOf,
          noShowIfPast: false,
          consult,
          bill,
        });
      });
      // One early booking of today becomes a no-show when the loader runs after its time (NO_SHOW_TOO_EARLY otherwise).
      if (offset === 0) {
        const firstBooked = live.find((l) => l.dayOffset === 0 && l.doctorKey === doc.key && l.stage === "booked" && !l.followUpOf);
        if (firstBooked) firstBooked.noShowIfPast = true;
      }
    }
  }
  return live;
}
export function generateDemoPlans(clinics: readonly ClinicSpec[], seed: string, now: Date): ClinicPlan[] {
  return clinics.map((c) => generateClinicPlan(c, seed, now));
}

// ---------------------------------------------------------------------------------------------------------------------
// Invariants (the generator's own proof; tests/demo/generator.spec.ts runs them and load.ts runs them before writing)
// ---------------------------------------------------------------------------------------------------------------------

export function checkPlanInvariants(plan: ClinicPlan): string[] {
  const problems: string[] = [];
  const { clinic, today } = plan;
  const staff = new Map(clinic.staff.map((s) => [s.key, s]));
  const add = (p: string) => problems.length < 50 && problems.push(p);
  const billOk = (key: string, b: BillPlan, mustBePaid: boolean | "partial") => {
    const subtotal = round2(b.items.reduce((s, i) => s + round2(i.unit_price * i.quantity), 0));
    if (round2(subtotal - b.discount) !== b.total) add(`${key}: bill total ${b.total} is not items ${subtotal} minus discount ${b.discount}`);
    if (b.discount < 0 || b.discount > subtotal) add(`${key}: discount out of range`);
    const paid = round2(b.payments.reduce((s, p) => s + p.amount, 0));
    if (paid > b.total) add(`${key}: paid ${paid} exceeds total ${b.total}`);
    if (b.payments.some((p) => p.amount <= 0)) add(`${key}: a payment is not positive`);
    if (mustBePaid === true && paid !== b.total) add(`${key}: done visit not paid in full`);
    if (mustBePaid === "partial" && !(paid > 0 && paid < b.total)) add(`${key}: part-paid visit is not part-paid`);
    const fee = b.items[0];
    if (fee.item_type !== "consultation" || (fee.unit_price !== clinic.consultationFee && fee.unit_price !== clinic.followUpFee)) add(`${key}: first line is not the clinic's consultation fee`);
  };
  const inHours = (doctorKey: string, iso: string, minutes: number) => {
    const day = istDate(new Date(iso));
    const start = Math.round((Date.parse(iso) - Date.parse(`${day}T00:00:00${IST_OFFSET}`)) / 60_000);
    return shiftsOn(staff.get(doctorKey)!, day).some((s) => start >= toMinutes(s.start) && start + minutes <= toMinutes(s.end));
  };

  for (const p of plan.patients) {
    if (!p.phone.startsWith(SYNTHETIC_PHONE_PREFIX) || p.phone.length !== SYNTHETIC_PHONE_PREFIX.length + 2) add(`patient ${p.key}: phone outside the synthetic range`);
    if (!p.registersLive && !p.registeredAt) add(`patient ${p.key}: never registered`);
  }
  const histByKey = new Map(plan.history.map((h) => [h.key, h]));
  const slotsByDoctor = new Map<string, [number, number, string][]>();
  for (const h of plan.history) {
    if (h.day >= today) add(`${h.key}: history visit is not in the past`);
    if (isHoliday(h.day)) add(`${h.key}: on a holiday`);
    const p = plan.patients[h.patientKey];
    if (!p.registeredAt || Date.parse(p.registeredAt) > Date.parse(h.createdAt)) add(`${h.key}: patient registered after the visit was created`);
    if (h.origin === "scheduled") {
      if (!h.scheduledAt || !inHours(h.doctorKey, h.scheduledAt, h.durationMinutes)) add(`${h.key}: scheduled outside the doctor's hours`);
      if (h.status !== "cancelled" && h.status !== "no_show") {
        const s = Date.parse(h.scheduledAt!);
        slotsByDoctor.set(h.doctorKey, [...(slotsByDoctor.get(h.doctorKey) ?? []), [s, s + h.durationMinutes * 60_000, h.key]]);
      }
    } else if (h.scheduledAt) add(`${h.key}: walk-in with an appointment time`);
    if (h.status === "completed") {
      if (!h.consult || !h.bill || !h.consult.diagnosis || !h.consult.notes || h.consult.medicines.length === 0) add(`${h.key}: completed without a full consultation and bill`);
      if (h.bill) billOk(h.key, h.bill, false);
      if (!h.tokenNumber || !h.calledAt || !h.completedAt) add(`${h.key}: completed without a token`);
      if (h.isFollowUp !== (h.bill?.items[0].unit_price === clinic.followUpFee && clinic.followUpFee !== clinic.consultationFee)) add(`${h.key}: follow-up fee mismatch`);
    } else if (h.consult || h.bill) add(`${h.key}: ${h.status} visit has a consultation or bill`);
    if (h.followUp) {
      if (h.status !== "completed" || h.consult?.followUpDate !== h.followUp.date) add(`${h.key}: follow-up does not match its consultation`);
      const later = plan.history.find((x) => x.patientKey === h.patientKey && x.isFollowUp && x.status === "completed" && x.day === h.followUp!.date && x.doctorKey === h.doctorKey);
      if (h.followUp.status === "attended" && !later) add(`${h.key}: attended follow-up without a follow-up visit`);
      if (h.followUp.status === "missed" && later) add(`${h.key}: missed follow-up has a visit`);
      if (h.followUp.status === "scheduled" && h.followUp.date < today) add(`${h.key}: scheduled follow-up in the past`);
      if (h.followUp.status !== "scheduled" && h.followUp.date >= today) add(`${h.key}: future follow-up not scheduled`);
    }
  }
  const tokens = new Set<string>();
  for (const h of plan.history) {
    if (h.tokenNumber) {
      const k = `${h.day}#${h.tokenNumber}`;
      if (tokens.has(k)) add(`${h.key}: duplicate token ${k}`);
      tokens.add(k);
    }
  }
  for (const l of plan.live) {
    if (l.day < today) add(`${l.key}: live visit in the past`);
    if (l.origin === "scheduled") {
      if (!l.scheduledAt || !inHours(l.doctorKey, l.scheduledAt, l.durationMinutes)) add(`${l.key}: live booking outside the doctor's hours`);
      else {
        const s = Date.parse(l.scheduledAt);
        slotsByDoctor.set(l.doctorKey, [...(slotsByDoctor.get(l.doctorKey) ?? []), [s, s + l.durationMinutes * 60_000, l.key]]);
      }
    } else if (l.stage !== "waiting" && l.stage !== "done" && !l.stage.startsWith("to_bill") && l.stage !== "with_doctor") add(`${l.key}: walk-in that has not arrived`);
    if (l.followUpOf) {
      const h = histByKey.get(l.followUpOf);
      if (!h || h.patientKey !== l.patientKey || h.followUp?.status !== "scheduled" || h.followUp.date !== l.day) add(`${l.key}: follow-up booking does not match its earlier visit`);
    }
    if (l.stage === "done" && l.bill) billOk(l.key, l.bill, true);
    if (l.stage === "done" && !l.bill) add(`${l.key}: done without a bill`);
    if (l.stage === "to_bill_partial") {
      if (l.bill) billOk(l.key, l.bill, "partial");
      else add(`${l.key}: part-paid without a bill`);
    }
    if ((l.stage === "done" || l.stage.startsWith("to_bill") || l.stage === "with_doctor") && !l.consult) add(`${l.key}: consulted without content`);
    if (l.dayOffset > 0 && !(l.stage === "booked" || l.stage === "confirmed")) add(`${l.key}: a future day is not a booking`);
  }
  for (const h of plan.history) {
    if (h.followUp?.status === "scheduled" && h.followUp.date < addDays(today, LIVE_DAYS) && !plan.live.some((l) => l.followUpOf === h.key)) add(`${h.key}: due follow-up in the live window is not booked`);
  }
  for (const [doc, list] of slotsByDoctor) {
    list.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < list.length; i++) if (list[i][0] < list[i - 1][1]) add(`${doc}: ${list[i - 1][2]} overlaps ${list[i][2]}`);
  }
  return problems;
}

/** Counts per clinic (what the seed prints and the runbook quotes). */
export function planCounts(plan: ClinicPlan) {
  const h = plan.history;
  const completed = h.filter((v) => v.status === "completed");
  return {
    patients: plan.patients.length,
    historyVisits: h.length,
    completed: completed.length,
    walkIns: h.filter((v) => v.origin === "walk_in").length,
    noShows: h.filter((v) => v.status === "no_show").length,
    cancelled: h.filter((v) => v.status === "cancelled").length,
    prescriptions: completed.length,
    followUps: h.filter((v) => v.followUp).length,
    followUpsAttended: h.filter((v) => v.followUp?.status === "attended").length,
    followUpsMissed: h.filter((v) => v.followUp?.status === "missed").length,
    billed: round2(completed.reduce((s, v) => s + (v.bill?.total ?? 0), 0)),
    live: Object.fromEntries(
      [...new Set(plan.live.map((l) => l.stage))].sort().map((s) => [s, plan.live.filter((l) => l.stage === s && l.dayOffset === 0).length]),
    ) as Record<string, number>,
    upcoming: plan.live.filter((l) => l.dayOffset > 0).length,
  };
}
