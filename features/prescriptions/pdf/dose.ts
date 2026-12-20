/**
 * The dose pattern of a printed prescription (CLQ-33, PO decision 2026-12-20): "1-0-1" prints large as 1 · 0 · 1 with Morn / Aft / Night under it, but
 * only when the stored dosage really is 3 or 4 dash-separated amounts (optionally with one unit). Anything else ("SOS", "Gargle 3 times a day",
 * "1 sachet in 1 litre water") is printed as typed: the parser never guesses. Pure and isomorphic: the PDF and the print view use this one parser.
 *
 * Accepted: each part is a whole number, a decimal ("0.5"), a vulgar fraction ("½", "¼", "¾") or a whole number with one ("1½"); the separator is a hyphen,
 * an en dash or an em dash, with optional spaces; a unit may follow the last part ("0-0-10 ml") or every part ("5ml-0-5ml") and must then be the same
 * unit everywhere. Units are a fixed list so a word such as "daily" or "after food" is never mistaken for one. A pattern of nothing but zeros is not a dose.
 */

export interface DosePattern {
  /** The amounts as printed ("1", "0", "½", "10"). */
  values: string[];
  /** "Morn", "Aft", "Night" (three parts) or "Morn", "Aft", "Eve", "Night" (four). */
  labels: string[];
  /** The unit, as typed but lower-cased ("ml", "tab"); null when none was written. */
  unit: string | null;
}

const LABELS_3 = ["Morn", "Aft", "Night"] as const;
const LABELS_4 = ["Morn", "Aft", "Eve", "Night"] as const;

const AMOUNT = String.raw`(?:\d{1,3}(?:\.\d{1,2})?[½¼¾]?|[½¼¾])`;
const UNITS = ["ml", "tab", "tabs", "cap", "caps", "drop", "drops", "puff", "puffs", "unit", "units", "iu", "mg", "mcg", "g", "tsp", "sachet", "sachets"];
const UNIT = `(?:${UNITS.join("|")})`;
const PART = new RegExp(`^(${AMOUNT})\\s*(${UNIT})?$`, "i");

/** The dose pattern of a dosage text, or null when it is not one (then the text prints as typed). */
export function parseDosePattern(dosage: string | null | undefined): DosePattern | null {
  if (typeof dosage !== "string") return null;
  const text = dosage.trim();
  if (text.length === 0 || text.length > 40) return null;
  const parts = text.split(/\s*[-–—]\s*/);
  if (parts.length !== 3 && parts.length !== 4) return null;
  const values: string[] = [];
  const units: (string | null)[] = [];
  for (const part of parts) {
    const m = PART.exec(part);
    if (!m) return null;
    values.push(m[1]);
    units.push(m[2] ? m[2].toLowerCase() : null);
  }
  // One unit: on the last part only, or the same unit on every part.
  const written = units.filter((u): u is string => u !== null);
  let unit: string | null = null;
  if (written.length > 0) {
    const lastOnly = written.length === 1 && units[units.length - 1] !== null;
    const everywhere = written.length === units.length && written.every((u) => u === written[0]);
    if (!lastOnly && !everywhere) return null;
    unit = written[0];
  }
  if (values.every((v) => /^0+(?:\.0+)?$/.test(v))) return null;
  return {
    values,
    labels: [...(values.length === 3 ? LABELS_3 : LABELS_4)],
    unit,
  };
}

/** True when an amount is zero ("0", "0.0"): printed lighter, so the doses that are taken stand out. */
export function isZeroDose(value: string): boolean {
  return /^0+(?:\.0+)?$/.test(value);
}

/** The words a screen reader or a text extractor gets for a pattern: "Morn 1, Aft 0, Night 1" (with the unit after each amount). */
export function dosePatternText(p: DosePattern): string {
  return p.values.map((v, i) => `${p.labels[i]} ${v}${p.unit ? ` ${p.unit}` : ""}`).join(", ");
}
