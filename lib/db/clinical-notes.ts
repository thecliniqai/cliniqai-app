import type { ClinicalNotes } from "@/lib/db/types";

/**
 * The clinical content of a visit lives in `public.clinical_notes` (V2-05 05-02a, rulings R-2…R-5), one row per visit
 * (PK `visit_id`, composite FK to `visits (tenant_id, id)`), created empty by a trigger when the visit is inserted.
 * The column names are the ones `visits` had (R-4), so mappers keep their field names. RLS: SELECT needs
 * `consultations:view`. No API role writes the row directly: the content is written by `save_consultation_draft` and the vitals
 * by `record_vitals` (V2-14 000201, 09B S-3: UPDATE (vitals) revoked from authenticated), both definer commands.
 *
 * The six `visits` columns were cleared and blocked by a CHECK (000053) and are dropped since 05-b0 (000079): clinical
 * content is read and written only through `clinical_notes`.
 *
 * Reads embed the row in the visit select with {@link clinicalNotesEmbed} and flatten it with
 * {@link withClinicalNotes}; when RLS hides the row (receptionist, admin) the embed is `null` and every field reads as
 * absent (`null`).
 */

/** The moved columns, in the order `visits` had them. */
export const CLINICAL_NOTE_FIELDS = [
  "vitals",
  "chief_complaints",
  "clinical_notes",
  "specialty_data",
  "investigations_advised",
  "advice",
] as const;

export type ClinicalNoteField = (typeof CLINICAL_NOTE_FIELDS)[number];

/** The key the embed is returned under in a visit row (`notes:clinical_notes(...)`): avoids the `clinical_notes` column. */
export const CLINICAL_NOTES_EMBED_KEY = "notes";

/**
 * PostgREST embed of the visit's clinical_notes row, for a select on `visits` (one-to-one over the composite FK).
 * `fields` defaults to every moved column; `withDraftVersion` adds `draft_version` (V2-09b R-2, the consult page).
 */
export function clinicalNotesEmbed(fields: readonly ClinicalNoteField[] = CLINICAL_NOTE_FIELDS, withDraftVersion = false): string {
  return `${CLINICAL_NOTES_EMBED_KEY}:clinical_notes(${[...fields, ...(withDraftVersion ? ["draft_version"] : [])].join(", ")})`;
}

/** The clinical content of one visit as the app reads it: each field `null` when absent or hidden by RLS. */
export type ClinicalContent = {
  [K in ClinicalNoteField]: ClinicalNotes[K] | null;
};

const ABSENT: ClinicalContent = {
  vitals: null,
  chief_complaints: null,
  clinical_notes: null,
  specialty_data: null,
  investigations_advised: null,
  advice: null,
};

/** The embedded notes of a visit row: an object, a one-element array (older PostgREST shapes) or `null`. */
export function embeddedClinicalNotes(row: unknown): Partial<ClinicalNotes> | null {
  if (!row || typeof row !== "object") return null;
  const embed = (row as Record<string, unknown>)[CLINICAL_NOTES_EMBED_KEY];
  const value = Array.isArray(embed) ? embed[0] : embed;
  return value && typeof value === "object" ? (value as Partial<ClinicalNotes>) : null;
}

/** Normalises a clinical_notes row (or its absence) to {@link ClinicalContent}. */
export function clinicalContent(notes: Partial<ClinicalNotes> | null | undefined): ClinicalContent {
  if (!notes) return { ...ABSENT };
  const out: ClinicalContent = { ...ABSENT };
  for (const field of CLINICAL_NOTE_FIELDS) {
    const value = notes[field];
    if (value !== undefined && value !== null) (out as Record<ClinicalNoteField, unknown>)[field] = value;
  }
  return out;
}

/**
 * A visit row selected with {@link clinicalNotesEmbed}, with the embedded notes flattened onto it under the original
 * column names (and the embed key removed). The legacy `visits` columns a `*` select still returns are overwritten,
 * so nothing reads them.
 */
export function withClinicalNotes<T extends object>(row: T): Omit<T, typeof CLINICAL_NOTES_EMBED_KEY> & ClinicalContent {
  const { [CLINICAL_NOTES_EMBED_KEY]: _embed, ...rest } = row as T & Record<string, unknown>;
  void _embed;
  return { ...(rest as Omit<T, typeof CLINICAL_NOTES_EMBED_KEY>), ...clinicalContent(embeddedClinicalNotes(row)) };
}
