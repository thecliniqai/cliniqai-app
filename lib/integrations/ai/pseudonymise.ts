/**
 * Mandatory pseudonymisation of everything the gateway sends to a provider (AI_STRATEGY §4.2; 12B-PLAN 12B-01 step 2). Pure: no I/O.
 *
 * 1. Typed identifiers become numbered placeholders: e-mail, ABHA address and number, Aadhaar, Indian mobile and landline numbers, PIN codes
 *    and dates in date-of-birth form.
 * 2. Known identifiers of this encounter (resolved on the server from the visit: the patient's and guardian's names, the doctor's and the
 *    clinic's names, the patient's stored phone and ID numbers) become `[PATIENT]`, `[GUARDIAN]`, `[DOCTOR]`, `[CLINIC]` (names) or a typed
 *    placeholder (numbers). Names match case-insensitively, as whole words, with common transliteration variants (aa/a, ee/i, oo/u, v/w,
 *    ph/f, sh/s, th/t, dh/d, kh/k, bh/b, gh/g, z/j, c/k/q, y/i, a silent final a or h).
 * 3. Any run of 10 or more digits left after that (single spaces, dots or hyphens between digits allowed) blocks the request: `blocked`.
 *
 * `restore` maps placeholders back for display only (AI §4.1 step 10); it is never applied to anything sent out.
 */

export type KnownIdentifierKind = "PATIENT" | "GUARDIAN" | "DOCTOR" | "CLINIC";

export interface KnownIdentifiers {
  /** Person or clinic names, by kind. */
  names: Array<{ kind: KnownIdentifierKind; value: string }>;
  /** Stored numbers of the patient (phone, guardian phone, ABHA, national id): matched as digit sequences. */
  numbers: string[];
}

export interface PseudonymisedText {
  text: string;
  /** Placeholder → the original text it replaced (first occurrence), for display only. */
  restoreMap: Record<string, string>;
  /** True when a 10+ digit run survived replacement (fail closed: the gateway refuses the call). */
  blocked: boolean;
  /** How many replacements were made (metric only). */
  replaced: number;
}

/** Titles and connectors never matched on their own (they are not identifying and are common clinical words). */
const NAME_STOP_WORDS = new Set([
  "mr", "mrs", "ms", "miss", "dr", "doctor", "smt", "shri", "sri", "kumari", "baby", "master", "md", "mbbs", "clinic", "hospital",
  "centre", "center", "care", "health", "medical", "the", "and", "of", "for", "de", "da", "bin", "binti", "son", "daughter", "wife",
]);

const TYPED: Array<{ label: string; re: RegExp }> = [
  { label: "EMAIL", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  // ABHA address (handle@abdm / @sbx).
  { label: "ABHA", re: /\b[A-Za-z0-9._-]{3,}@(?:abdm|sbx)\b/gi },
  // ABHA number 14 digits, usually 2-4-4-4.
  { label: "ABHA", re: /\b\d{2}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}\b/g },
  // Aadhaar: 12 digits, 4-4-4 (first digit 2-9).
  { label: "AADHAAR", re: /\b[2-9]\d{3}[-\s]?\d{4}[-\s]?\d{4}\b/g },
  // Indian mobile: optional +91 / 91 / 0, then 6-9 and 9 digits (spacing 5-5, 3-3-4 or none).
  { label: "PHONE", re: /(?<![\d+])(?:\+?91[-\s]?|0)?(?:[6-9]\d{4}[-\s]?\d{5}|[6-9]\d{2}[-\s]?\d{3}[-\s]?\d{4}|[6-9]\d{2}[-\s]?\d{2}[-\s]?\d{5})(?!\d)/g },
  // Landline with STD code: 0 + 2-4 digit code + 6-8 digit number.
  { label: "PHONE", re: /\b0\d{2,4}[-\s]\d{6,8}\b/g },
  // Dates in date-of-birth form: dd/mm/yyyy, dd-mm-yy, dd.mm.yyyy, yyyy-mm-dd, 12 Jan 1985, Jan 12, 1985.
  { label: "DATE", re: /\b\d{1,2}[/.-]\d{1,2}[/.-](?:\d{4}|\d{2})\b/g },
  { label: "DATE", re: /\b(?:19|20)\d{2}[/.-]\d{1,2}[/.-]\d{1,2}\b/g },
  {
    label: "DATE",
    re: /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+(?:19|20)\d{2}\b/gi,
  },
  { label: "DATE", re: /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+(?:19|20)\d{2}\b/gi },
  // DOB keyword with any date-like value.
  { label: "DATE", re: /\b(?:dob|d\.o\.b\.?|date of birth|born on)\s*[:-]?\s*[0-9][0-9/.\- ]{4,}/gi },
  // PIN code (6 digits, first 1-9), standing alone.
  { label: "PIN", re: /\b[1-9]\d{2}\s?\d{3}\b/g },
];

/** Ten or more digits with at most one space, dot or hyphen between neighbours. */
const DIGIT_RUN = /\d(?:[\s.-]?\d){9,}/;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A regex source that matches `token` and its common Latin transliteration variants. Built from the lower-cased token: consonant digraphs and
 * vowel lengths are folded to classes. Never matches across a word boundary (the caller wraps it).
 */
export function transliterationPattern(token: string): string {
  const t = token.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  let out = "";
  let i = 0;
  const isVowel = (c: string) => "aeiou".includes(c) || (c === "y" && i > 0);
  const VOWEL_RUNS: Array<[string, string]> = [
    ["aa", "a{1,2}"],
    ["ai", "(?:ai|ay|e)"],
    ["ay", "(?:ai|ay|e)"],
    ["au", "(?:au|ou|o)"],
    ["ou", "(?:au|ou|o)"],
    ["ee", "(?:ee|i|y)"],
    ["oo", "(?:oo|u)"],
    ["a", "a{1,2}"],
    ["e", "(?:e|ee|ai|a)"],
    ["i", "(?:i|ee|y)"],
    ["y", "(?:i|ee|y)"],
    ["o", "(?:o|oo|au)"],
    ["u", "(?:u|oo)"],
  ];
  while (i < t.length) {
    const two = t.slice(i, i + 2);
    const c = t[i];
    if (isVowel(c)) {
      const [run, cls] = VOWEL_RUNS.find(([r]) => t.startsWith(r, i)) ?? [c, escapeRe(c)];
      const isFinal = i + run.length === t.length;
      // A final a/aa/ah is optional on longer names (Rekha/Rekh, Ramesha/Ramesh); short names keep it (Sita is not "sit").
      out += isFinal && run.startsWith("a") && t.length >= 5 ? `(?:${cls}h?)?` : cls;
      i += run.length;
      continue;
    }
    if (two === "ph" || c === "f") {
      out += "(?:ph|f)";
      i += two === "ph" ? 2 : 1;
      continue;
    }
    if (two === "ch") {
      out += "(?:chh|ch|c)";
      i += t.startsWith("chh", i) ? 3 : 2;
      continue;
    }
    // s/z are one sound in transliteration (Sunrise/Sunrize); a consonant may be doubled (Ramesh/Ramessh) and aspirated (t/th).
    const cls = (ch: string) => (ch === "s" || ch === "z" ? "[sz]" : ch === "j" ? "[jz]" : escapeRe(ch));
    if (["sh", "th", "dh", "kh", "bh", "gh", "jh"].includes(two)) {
      out += `${cls(two[0])}{1,2}h?`;
      i += 2;
      continue;
    }
    if ("stdbgjz".includes(c)) {
      out += `${cls(c)}{1,2}h?`;
      i += t[i + 1] === c ? 2 : 1;
      continue;
    }
    if (c === "c" || c === "k" || c === "q") {
      out += "(?:ck|k|c|q)h?";
      i += two === "ck" ? 2 : 1;
      continue;
    }
    // Doubled consonants match single and double.
    if (t[i + 1] === c) {
      out += `${escapeRe(c)}{1,2}`;
      i += 2;
      continue;
    }
    out += escapeRe(c);
    i += 1;
  }
  // A silent final h (Rekha/Rekhah).
  return `${out}h?`;
}

/** The name tokens worth matching: letters only, at least 3 characters, not a title or connector. */
export function nameTokens(value: string): string[] {
  return value
    .split(/[^\p{L}]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !NAME_STOP_WORDS.has(t.toLowerCase()));
}

const digitsOf = (s: string) => s.replace(/\D/g, "");

export function pseudonymise(text: string, known: KnownIdentifiers): PseudonymisedText {
  const restoreMap: Record<string, string> = {};
  const counters: Record<string, number> = {};
  let replaced = 0;
  let out = text.normalize("NFC");

  // 2a. Known numbers first (a stored phone in any spacing), as typed placeholders.
  for (const raw of known.numbers) {
    const digits = digitsOf(raw);
    if (digits.length < 6) continue;
    // The last 10 digits for phones (+91 prefixes vary); the full sequence for ids.
    const core = digits.length > 10 && digits.startsWith("91") ? digits.slice(-10) : digits;
    const pattern = core.split("").map(escapeRe).join("[\\s.-]?");
    const re = new RegExp(`(?:\\+?91[\\s-]?)?(?<!\\d)${pattern}(?!\\d)`, "g");
    out = out.replace(re, (m) => {
      replaced += 1;
      const n = (counters.ID = (counters.ID ?? 0) + 1);
      const ph = `[ID_${n}]`;
      restoreMap[ph] = m;
      return ph;
    });
  }

  // 1. Typed identifiers.
  for (const { label, re } of TYPED) {
    out = out.replace(re, (m) => {
      replaced += 1;
      const n = (counters[label] = (counters[label] ?? 0) + 1);
      const ph = `[${label}_${n}]`;
      restoreMap[ph] = m;
      return ph;
    });
  }

  // 2b. Known names: the full value first, then each token, longest first, with transliteration variants.
  const entries: Array<{ kind: KnownIdentifierKind; token: string }> = [];
  for (const { kind, value } of known.names) {
    if (!value || !value.trim()) continue;
    for (const token of nameTokens(value)) entries.push({ kind, token });
  }
  entries.sort((a, b) => b.token.length - a.token.length);
  for (const { kind, token } of entries) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${transliterationPattern(token)}(?![\\p{L}\\p{N}])`, "giu");
    out = out.replace(re, (m) => {
      replaced += 1;
      const ph = `[${kind}]`;
      if (!(ph in restoreMap)) restoreMap[ph] = m;
      return ph;
    });
  }

  return { text: out, restoreMap, blocked: DIGIT_RUN.test(out), replaced };
}

/** Puts the originals back for display (AI §4.1 step 10). Never used on a provider body. */
export function restore(text: string, restoreMap: Record<string, string>): string {
  return text.replace(/\[(?:PATIENT|GUARDIAN|DOCTOR|CLINIC|EMAIL|ABHA|AADHAAR|PHONE|DATE|PIN|ID)(?:_\d+)?\]/g, (ph) => restoreMap[ph] ?? ph);
}

/** True when `text` still holds a 10+ digit run (the block rule), for callers that check a whole body. */
export function hasDigitRun(text: string): boolean {
  return DIGIT_RUN.test(text);
}
