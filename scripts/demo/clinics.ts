/**
 * CLQ-20: the three demo clinics (General Physician only, per CLQ-18). Names, people and places are invented.
 *
 * A clinic's staff list is its demo logins: every member gets one login, `<local>@<slug>.demo.example.test`. The
 * reserved `demo.example.test` domain is also the demo marker: a demo tenant is a clinic whose owner's login is in that
 * domain (see `load.ts`), and only those tenants are ever reset.
 */

export const DEMO_DOMAIN = "demo.example.test";

export type Role = "owner" | "admin" | "doctor" | "nurse" | "receptionist";
export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** A shift in clinic-local time, "HH:MM". */
export interface Shift {
  start: string;
  end: string;
}
export type WeeklyHours = Record<Weekday, Shift[]>;

export interface StaffSpec {
  key: string;
  /** Login local part; the email is `<local>@<slug>.demo.example.test`. */
  local: string;
  fullName: string;
  roles: Role[];
  /** Sees patients (an owner with `owner_is_practicing_doctor`, or a member with the doctor role). */
  consults: boolean;
  hours?: WeeklyHours;
  qualifications?: string;
  regNo?: string;
}

export interface ClinicSpec {
  key: string;
  slug: string;
  name: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  localities: { area: string; pincode: string }[];
  consultationFee: number;
  followUpFee: number;
  slotMinutes: number;
  patients: number;
  /** Visits per consulting doctor per open day: [min, max]. */
  visitsPerDoctorDay: [number, number];
  walkInShare: number;
  staff: StaffSpec[];
}

const MORNING_EVENING = (m: [string, string], e: [string, string] | null, sunday: [string, string] | null): WeeklyHours => {
  const day = (): Shift[] => [{ start: m[0], end: m[1] }, ...(e ? [{ start: e[0], end: e[1] }] : [])];
  return {
    sunday: sunday ? [{ start: sunday[0], end: sunday[1] }] : [],
    monday: day(), tuesday: day(), wednesday: day(), thursday: day(), friday: day(), saturday: day(),
  };
};

/**
 * Every clinic opens on Sunday mornings as well, so "today" has live data on every date a demo can fall on.
 * Fixed national holidays are closed in the history (see `generate.ts`), never in the live window.
 */
export const CLINICS: readonly ClinicSpec[] = [
  {
    key: "solo",
    slug: "solo",
    name: "Kulkarni Family Clinic",
    address: "Shop 4, Sai Residency, Karve Road, Kothrud, Pune 411038",
    city: "Pune",
    state: "Maharashtra",
    pincode: "411038",
    localities: [
      { area: "Kothrud", pincode: "411038" }, { area: "Karve Nagar", pincode: "411052" }, { area: "Warje", pincode: "411058" },
      { area: "Erandwane", pincode: "411004" }, { area: "Bavdhan", pincode: "411021" },
    ],
    consultationFee: 400,
    followUpFee: 200,
    slotMinutes: 15,
    patients: 280,
    visitsPerDoctorDay: [9, 15],
    walkInShare: 0.35,
    staff: [
      {
        key: "owner", local: "doctor", fullName: "Dr Sameer Kulkarni", roles: ["owner"], consults: true,
        qualifications: "MBBS, MD (General Medicine)", regNo: "DEMO-MMC-100101",
        hours: MORNING_EVENING(["10:00", "13:30"], ["17:30", "21:00"], ["10:00", "13:00"]),
      },
      { key: "reception", local: "reception", fullName: "Sunita Pawar", roles: ["receptionist"], consults: false },
    ],
  },
  {
    key: "multi",
    slug: "multi",
    name: "Arogya Health Centre",
    address: "2nd Floor, Green Park Plaza, 80 Feet Road, Indiranagar, Bengaluru 560038",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560038",
    localities: [
      { area: "Indiranagar", pincode: "560038" }, { area: "HAL 2nd Stage", pincode: "560008" }, { area: "Domlur", pincode: "560071" },
      { area: "Jeevan Bima Nagar", pincode: "560075" }, { area: "Ulsoor", pincode: "560008" }, { area: "CV Raman Nagar", pincode: "560093" },
    ],
    consultationFee: 600,
    followUpFee: 300,
    slotMinutes: 15,
    patients: 460,
    visitsPerDoctorDay: [7, 12],
    walkInShare: 0.25,
    staff: [
      {
        key: "owner", local: "owner", fullName: "Dr Ramesh Iyer", roles: ["owner"], consults: true,
        qualifications: "MBBS, MD (Internal Medicine)", regNo: "DEMO-KMC-200201",
        hours: MORNING_EVENING(["09:00", "13:00"], null, ["09:30", "12:30"]),
      },
      {
        key: "doctor2", local: "doctor", fullName: "Dr Priya Nair", roles: ["doctor"], consults: true,
        qualifications: "MBBS, DNB (Family Medicine)", regNo: "DEMO-KMC-200202",
        hours: MORNING_EVENING(["10:00", "14:00"], ["18:00", "20:30"], ["10:00", "13:00"]),
      },
      {
        key: "doctor3", local: "doctor2", fullName: "Dr Arjun Reddy", roles: ["doctor"], consults: true,
        qualifications: "MBBS", regNo: "DEMO-KMC-200203",
        hours: MORNING_EVENING(["16:00", "21:00"], null, ["09:30", "12:30"]),
      },
      { key: "nurse", local: "nurse", fullName: "Lata Menon", roles: ["nurse"], consults: false },
      { key: "reception", local: "reception", fullName: "Kavya Shetty", roles: ["receptionist"], consults: false },
      { key: "admin", local: "admin", fullName: "Vinod Rao", roles: ["admin"], consults: false },
    ],
  },
  {
    key: "small",
    slug: "small",
    name: "Shree Swami Samarth Clinic",
    address: "Ground Floor, Laxmi Niwas, College Road, Nashik 422005",
    city: "Nashik",
    state: "Maharashtra",
    pincode: "422005",
    localities: [
      { area: "College Road", pincode: "422005" }, { area: "Gangapur Road", pincode: "422013" }, { area: "Panchavati", pincode: "422003" },
      { area: "Indira Nagar", pincode: "422009" },
    ],
    consultationFee: 300,
    followUpFee: 150,
    slotMinutes: 10,
    patients: 200,
    visitsPerDoctorDay: [6, 11],
    walkInShare: 0.7,
    staff: [
      {
        key: "owner", local: "owner", fullName: "Dr Meera Deshpande", roles: ["owner"], consults: true,
        qualifications: "MBBS, DGO", regNo: "DEMO-MMC-300301",
        hours: MORNING_EVENING(["08:30", "12:30"], ["17:00", "20:00"], ["09:00", "12:00"]),
      },
      {
        // CLQ-19: one person, two roles (a doctor who also runs the clinic's admin).
        key: "doctorAdmin", local: "doctor-admin", fullName: "Dr Nikhil Joshi", roles: ["admin", "doctor"], consults: true,
        qualifications: "MBBS", regNo: "DEMO-MMC-300302",
        hours: MORNING_EVENING(["17:00", "20:00"], null, ["09:00", "12:00"]),
      },
      // CLQ-19: the front desk and triage are one person.
      { key: "frontDesk", local: "front-desk", fullName: "Rupali Gaikwad", roles: ["nurse", "receptionist"], consults: false },
    ],
  },
];

export function staffEmail(clinic: Pick<ClinicSpec, "slug">, staff: Pick<StaffSpec, "local">): string {
  return `${staff.local}@${clinic.slug}.${DEMO_DOMAIN}`;
}

/** Whether an email is a demo login (the reset's marker). */
export function isDemoEmail(email: string | null | undefined): boolean {
  return typeof email === "string" && email.toLowerCase().endsWith(`.${DEMO_DOMAIN}`) && /^[a-z0-9.-]+@[a-z0-9-]+\./.test(email.toLowerCase());
}

/** The highest role (memberships.role is derived from roles; owner > admin > doctor > nurse > receptionist). */
export function primaryRole(roles: readonly Role[]): Role {
  const order: Role[] = ["owner", "admin", "doctor", "nurse", "receptionist"];
  return order.find((r) => roles.includes(r))!;
}
