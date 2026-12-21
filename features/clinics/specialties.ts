/**
 * The practice speciality catalogue (CLQ-18, migration 000197): the one code list of the keys `tenants.specialties` stores and
 * `platform_settings.enabled_specialties` releases. The database CHECKs the same six keys (tests/clinics/specialties-db.spec.ts asserts it).
 *
 * A speciality is offered only once it is released platform-wide (`public.enabled_specialties()`, set by SQL); the others are shown as
 * "Coming soon". The database trigger `tenants_specialties_gate` refuses an added, unreleased one whatever the caller (the backend gate);
 * a speciality a clinic already stored is kept (PO D2).
 */
export const SPECIALTIES = [
  { key: "general_physician", label: "General Physician" },
  { key: "dental", label: "Dental" },
  { key: "obgyn", label: "Gynaecology/Obstetrics" },
  { key: "pediatrics", label: "Pediatrics" },
  { key: "dermatology", label: "Dermatology" },
  { key: "orthopedics", label: "Orthopedics" },
] as const;

export type SpecialtyKey = (typeof SPECIALTIES)[number]["key"];

export const SPECIALTY_KEYS = SPECIALTIES.map((s) => s.key) as [SpecialtyKey, ...SpecialtyKey[]];

/** The speciality every clinic has: a clinic with none stored is general physician (PO D5). */
export const DEFAULT_SPECIALTY: SpecialtyKey = "general_physician";

/** The doctor-level speciality (`memberships.default_specialty`): the keys the consult tools exist for. */
export const DOCTOR_SPECIALTY_KEYS = ["general_physician", "dental", "pediatrics"] as const satisfies readonly SpecialtyKey[];
export type DoctorSpecialtyKey = (typeof DOCTOR_SPECIALTY_KEYS)[number];

/** The refusal the gate raises (P0001) and the words the user sees. */
export const SPECIALTY_NOT_AVAILABLE = "SPECIALTY_NOT_AVAILABLE";
export const SPECIALTY_COMING_SOON_MESSAGE = "This speciality is coming soon.";

export function isSpecialtyKey(value: unknown): value is SpecialtyKey {
  return typeof value === "string" && (SPECIALTY_KEYS as readonly string[]).includes(value);
}

export function specialtyLabel(key: string): string {
  return SPECIALTIES.find((s) => s.key === key)?.label ?? key;
}

/** The released list as read from the database, reduced to known keys; general physician is always in it. */
export function normaliseEnabled(values: readonly unknown[] | null | undefined): SpecialtyKey[] {
  const keys = (values ?? []).filter(isSpecialtyKey);
  return keys.includes(DEFAULT_SPECIALTY) ? keys : [DEFAULT_SPECIALTY, ...keys];
}

/**
 * Whether a doctor-level speciality may be saved (PO D3: the UI and server gate, no trigger): the one already stored (kept as it is, like the
 * clinic's own list), or a doctor speciality key that is released.
 */
export function doctorSpecialtyAllowed(next: string, current: string | null | undefined, enabled: readonly string[]): boolean {
  if (next === current) return true;
  return (DOCTOR_SPECIALTY_KEYS as readonly string[]).includes(next) && enabled.includes(next);
}
