/**
 * The one rule for a doctor's name on screen, in documents and in messages (CLQ-40; first written for messages in PR #64/#70): never "Dr. Dr".
 * A stored name that already starts with a title ("Dr.", "Dr ", "Dr.Rao", "Doctor ", any case, after trimming) is not prefixed again. A name that only
 * starts with the letters "Dr" ("Drew") is never cut. Pure: safe in client and server code, PDFs and message templates.
 *
 * - {@link formatDoctorName} (screens and documents): "Sameer Kulkarni" -> "Dr. Sameer Kulkarni"; a titled name prints as the doctor stored it
 *   ("Dr Sameer Kulkarni" stays "Dr Sameer Kulkarni").
 * - {@link withDoctorPrefix} (message parameters, fitted to approved template text): always exactly "Dr. " + the bare name.
 */

/**
 * One leading title: "Dr." (with or without a space after it), or "Dr" / "Doctor" followed by a space. As SQL matches it (`dr.%`, `dr %`), plus
 * "Doctor ". A lone "Doctor" (the unnamed fallback) is not a title.
 */
const DOCTOR_PREFIX = /^\s*(?:dr\.|dr(?=\s)|doctor(?=\s))\s*/i;

/** The name without any leading title ("Dr. Dr. Aditi Rao" -> "Aditi Rao", "Doctor Rao" -> "Rao"); empty when nothing else is left. */
export function stripDoctorPrefix(name: string): string {
  let out = name.trim();
  while (DOCTOR_PREFIX.test(out)) out = out.replace(DOCTOR_PREFIX, "").trim();
  return out;
}

/**
 * The producers' fallbacks for a doctor without a name ("Doctor": `private.doctor_display_name`; "your doctor":
 * `private.produce_appointment_reminders`). Never prefixed, and replaced at send time when the real name is known.
 */
export const UNNAMED_DOCTOR: ReadonlySet<string> = new Set(["doctor", "your doctor"]);

/**
 * The name with exactly one "Dr. " prefix ("Sameer Kulkarni", "Dr Sameer Kulkarni" and "Dr. Dr. Sameer Kulkarni" all give "Dr. Sameer Kulkarni").
 * An unnamed fallback ("Doctor", "your doctor") is kept as it is; an empty name stays empty.
 */
export function withDoctorPrefix(name: string): string {
  const bare = stripDoctorPrefix(name);
  if (!bare || UNNAMED_DOCTOR.has(bare.toLowerCase())) return bare || name.trim();
  return `Dr. ${bare}`;
}

/** True when the name already starts with a title ("Dr.", "Dr ", "Doctor "), after trimming, in any case. */
export function hasDoctorTitle(name: string): boolean {
  return DOCTOR_PREFIX.test(name.trim());
}

/**
 * A doctor's name for a screen or a document (CLQ-40): "Dr. " is added only when the stored name has no title yet; a titled name is kept as stored
 * (trimmed). An unnamed fallback ("Doctor", "your doctor") and an empty name are kept as they are.
 */
export function formatDoctorName(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed || hasDoctorTitle(trimmed) || UNNAMED_DOCTOR.has(trimmed.toLowerCase())) return trimmed;
  return `Dr. ${trimmed}`;
}
