import type { ScribeItem, ScribeOutput } from "./schemas/scribe.v1";

/**
 * The scribe's safety post-checks (AI_STRATEGY §4.3, §4.4 Rule H3; 12B-PLAN 12B-01 tests). Mechanical, never by prompt; drop or flag, never
 * "repair". Pure.
 *
 * - Grounding: after case and whitespace normalisation, every item's `source_span` must be a substring of the (pseudonymised) input; otherwise
 *   it is dropped and counted as a fabrication. Expansions survive ("c/o fvr x3d" → "Fever for 3 days"); invented items do not.
 * - Examination: empty unless the input carries an examination marker (o/e, on examination, p/a, chest, …); items without one are dropped and
 *   counted.
 * - Drugs in advice: a medicine named in an advice item must be written in the input (by name or a fixed abbreviation, e.g. PCM); otherwise the
 *   item is dropped and counted (an invented drug). A doctor-written one is kept and flagged `moveToRx` for the UI.
 */

export interface CheckedItem extends ScribeItem {
  /** Advice that names a medicine the doctor wrote: the panel shows "move to Rx" (never silently removed). */
  moveToRx: boolean;
}

export interface CheckedDraft {
  complaints: CheckedItem[];
  examination: CheckedItem[];
  advice: CheckedItem[];
  diagnosis_as_written: CheckedItem[];
  /** Items dropped by the checks (ai_calls.fabrication_drops). */
  fabricationDrops: number;
}

export function normaliseForMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Examination markers of Indian OPD shorthand (Rule H3, the v1 "Negative Syllogism" intent). */
const EXAM_MARKER =
  /(?:^|[^a-z])(?:o\/e|o\.e\.?|oe:|on exam(?:ination)?|exam(?:ination)?|e\/o|p\/a|p\/r|p\/v|s\/e|l\/e|rs|cvs|cns|chest|throat|abdomen|abd|ent|tonsils?|pharynx|ear|nbs|aebe|nad|sounds)(?:$|[^a-z])/;

/** Fixed abbreviation pairs for medicine names (either spelling in the input grounds the other in the output). */
const DRUG_ALIASES: Record<string, string[]> = {
  paracetamol: ["pcm", "paracetamol", "acetaminophen", "dolo", "crocin", "calpol"],
  amoxicillin: ["amox", "amoxicillin", "amoxycillin"],
  "amoxicillin clavulanate": ["amoxyclav", "augmentin", "co-amoxiclav"],
  azithromycin: ["azithro", "azithromycin", "azee"],
  ibuprofen: ["ibu", "ibuprofen", "brufen"],
  cetirizine: ["cetirizine", "cetzine", "cet"],
  levocetirizine: ["levocet", "levocetirizine"],
  pantoprazole: ["panto", "pantoprazole", "pan"],
  omeprazole: ["omez", "omeprazole"],
  ondansetron: ["ondem", "ondansetron", "emeset"],
  metformin: ["metformin", "glycomet"],
  "oral rehydration salts": ["ors", "oral rehydration"],
};

/** Medicine words: dosage forms, strengths and common generics. */
const DOSAGE_FORM = /\b(?:tab|tabs|tablet|tablets|cap|caps|capsule|capsules|syp|syr|syrup|susp|suspension|inj|injection|oint|ointment|gel|cream|drops?|gtt|neb|nebuli[sz]ation|inhaler|sachet|lotion)\b\.?/;
const STRENGTH = /\b\d+(?:\.\d+)?\s?(?:mg|mcg|µg|g|gm|ml|iu|units?)\b/;
const GENERICS = [
  "paracetamol", "pcm", "acetaminophen", "dolo", "crocin", "calpol", "ibuprofen", "brufen", "diclofenac", "aceclofenac", "nimesulide",
  "amoxicillin", "amoxycillin", "amox", "augmentin", "amoxyclav", "azithromycin", "azithro", "azee", "cefixime", "cefuroxime", "ceftriaxone",
  "ciprofloxacin", "cipro", "ofloxacin", "levofloxacin", "doxycycline", "metronidazole", "flagyl", "cotrimoxazole", "nitrofurantoin",
  "cetirizine", "levocetirizine", "levocet", "fexofenadine", "montelukast", "chlorpheniramine", "pantoprazole", "panto", "omeprazole",
  "rabeprazole", "ranitidine", "domperidone", "ondansetron", "ondem", "metformin", "glimepiride", "insulin", "amlodipine", "telmisartan",
  "losartan", "atenolol", "metoprolol", "atorvastatin", "rosuvastatin", "aspirin", "ecosprin", "clopidogrel", "salbutamol", "budesonide",
  "prednisolone", "dexamethasone", "hydrocortisone", "ors", "zinc", "iron", "folic", "calcium", "vitamin", "multivitamin", "albendazole",
  "ivermectin", "fluconazole", "clotrimazole", "mupirocin", "betadine", "povidone", "antibiotic", "antibiotics", "steroid", "steroids",
];
const GENERIC_RE = new RegExp(`\\b(?:${GENERICS.map((g) => g.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`, "g");

/** The medicine words of `text` (lower case). Empty when it names none. */
export function drugMentions(text: string): string[] {
  const t = normaliseForMatch(text);
  const out = new Set<string>();
  for (const m of t.match(GENERIC_RE) ?? []) out.add(m);
  const form = t.match(DOSAGE_FORM);
  if (form) out.add(form[0].replace(/\.$/, ""));
  const strength = t.match(STRENGTH);
  if (strength) out.add(strength[0]);
  return [...out];
}

/** True when the medicine word `word` (or a fixed alias of it) is written in `input`. */
function drugWordInInput(word: string, input: string): boolean {
  const has = (w: string) => new RegExp(`(?:^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`).test(input);
  if (has(word)) return true;
  // Dosage forms: any spelling of the same form (tab / tablet).
  const FORM_GROUPS = [
    ["tab", "tabs", "tablet", "tablets"],
    ["cap", "caps", "capsule", "capsules"],
    ["syp", "syr", "syrup", "susp", "suspension"],
    ["inj", "injection"],
    ["oint", "ointment"],
    ["drop", "drops", "gtt"],
    ["neb", "nebulisation", "nebulization"],
  ];
  for (const group of FORM_GROUPS) if (group.includes(word) && group.some(has)) return true;
  for (const aliases of Object.values(DRUG_ALIASES)) if (aliases.includes(word) && aliases.some(has)) return true;
  // A strength: the same number in the input (500 mg / 500mg / 500).
  const n = word.match(/^\d+(?:\.\d+)?/);
  if (n && has(n[0])) return true;
  return false;
}

function grounded(item: ScribeItem, input: string): boolean {
  const span = normaliseForMatch(item.source_span);
  return span.length > 0 && input.includes(span);
}

/** Runs every check over a schema-valid output against the pseudonymised input the provider saw. */
export function postCheck(output: ScribeOutput, pseudonymisedInput: string): CheckedDraft {
  const input = normaliseForMatch(pseudonymisedInput);
  let drops = 0;
  const keep = (items: ScribeItem[], extra?: (item: ScribeItem) => CheckedItem | null): CheckedItem[] => {
    const out: CheckedItem[] = [];
    for (const item of items) {
      if (!grounded(item, input)) {
        drops += 1;
        continue;
      }
      const checked = extra ? extra(item) : { ...item, moveToRx: false };
      if (!checked) {
        drops += 1;
        continue;
      }
      out.push(checked);
    }
    return out;
  };

  const examAllowed = EXAM_MARKER.test(input);
  const examination = examAllowed ? keep(output.examination) : (drops += output.examination.length, []);

  const advice = keep(output.advice, (item) => {
    const words = drugMentions(item.text);
    if (words.length === 0) return { ...item, moveToRx: false };
    // Every medicine word of the expansion must be written by the doctor; otherwise the item is invented (dropped, counted).
    if (!words.every((w) => drugWordInInput(w, input))) return null;
    return { ...item, moveToRx: true };
  });

  return {
    complaints: keep(output.complaints),
    examination,
    advice,
    diagnosis_as_written: keep(output.diagnosis_as_written),
    fabricationDrops: drops,
  };
}
