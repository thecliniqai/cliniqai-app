/**
 * V2-12B 12B-01 L1 (AI_STRATEGY §4.2, §7 L1 "pseudonymise() corpus ≥ 100 synthetic strings including Hinglish, names inside text, phone formats";
 * pass bar 100%). Every string is synthetic: the names are invented, the numbers are outside real allocations or of the documentation kind.
 *
 * For each case: the identifiers listed in `gone` are absent from the output (case-insensitively), the clinical words in `kept` survive, and
 * `blocked` is as stated (a 10+ digit run left after replacement blocks the call).
 */
import { describe, expect, it } from "vitest";
import { hasDigitRun, pseudonymise, restore, transliterationPattern, type KnownIdentifiers } from "@/lib/integrations/ai/pseudonymise";

const KNOWN: KnownIdentifiers = {
  names: [
    { kind: "PATIENT", value: "Ramesh Kumar Sharma" },
    { kind: "GUARDIAN", value: "Sunita Devi" },
    { kind: "DOCTOR", value: "Dr. Priti Verma" },
    { kind: "CLINIC", value: "Sunrise Family Clinic" },
  ],
  numbers: ["+91 98123 45678", "+919845012345", "12-3456-7890-1234"],
};

interface Case {
  input: string;
  gone?: string[];
  kept?: string[];
  /** true: the call is blocked; "any": masked by a typed pattern or blocked, either way the number does not survive. */
  blocked?: boolean | "any";
}

// Phone formats (typed placeholder), each inside OPD text.
const PHONES = [
  "9876543210", "98765 43210", "98765-43210", "+91 9876543210", "+91-98765-43210", "+919876543210", "919876543210", "09876543210",
  "987 654 3210", "+91 987 654 3210", "7012345678", "6123456789", "8899001122", "+91 70123 45678", "044-24567890", "0124 4567890",
];
const phoneCases: Case[] = PHONES.flatMap((p) => [
  { input: `c/o fever 3d, call pt on ${p} for reports`, gone: [p], kept: ["fever", "3d", "reports"] },
  { input: `bukhar 2 din se, mob ${p}, adv rest`, gone: [p], kept: ["bukhar", "rest"] },
]);

// Stored numbers of this patient, in other spellings.
const storedCases: Case[] = [
  { input: "pt number 98123 45678 cough 2d", gone: ["98123 45678"], kept: ["cough"] },
  { input: "alt no 9812345678, sore throat", gone: ["9812345678"], kept: ["sore throat"] },
  { input: "whatsapp +91-98450-12345 for f/u", gone: ["98450-12345"], kept: ["f/u"] },
  { input: "ABHA 12-3456-7890-1234 linked", gone: ["12-3456-7890-1234"], kept: ["linked"] },
  { input: "abha no 12345678901234 verify", gone: ["12345678901234"], kept: ["verify"] },
];

// Typed identifiers other than phones.
const typedCases: Case[] = [
  { input: "Aadhaar 2345 6789 0123 seen, c/o headache", gone: ["2345 6789 0123"], kept: ["headache"] },
  { input: "aadhar 234567890123 c/o giddiness", gone: ["234567890123"], kept: ["giddiness"] },
  { input: "uid 3456-7890-1234 cough", gone: ["3456-7890-1234"], kept: ["cough"] },
  { input: "abha ramesh.sharma@abdm linked", gone: ["ramesh.sharma@abdm"], kept: ["linked"] },
  { input: "abha address rks1985@sbx", gone: ["rks1985@sbx"] },
  { input: "send report to ramesh.k@example.com", gone: ["ramesh.k@example.com"], kept: ["send report"] },
  { input: "mail synthetic_user+opd@mail.example.org pls", gone: ["synthetic_user+opd@mail.example.org"] },
  { input: "lives near 560038, c/o cough", gone: ["560038"], kept: ["cough"] },
  { input: "PIN 110 001 area", gone: ["110 001"] },
  { input: "dob 12/03/1985 c/o fever", gone: ["12/03/1985"], kept: ["fever"] },
  { input: "DOB: 03-11-1979, k/c/o HTN", gone: ["03-11-1979"], kept: ["HTN"] },
  { input: "born on 1990-07-21, wt 60", gone: ["1990-07-21"], kept: ["wt 60"] },
  { input: "d.o.b. 5.6.92 headache", gone: ["5.6.92"], kept: ["headache"] },
  { input: "date of birth 14 Feb 1988, c/o rash", gone: ["14 Feb 1988"], kept: ["rash"] },
  { input: "dob Jan 2, 1975 knee pain", gone: ["Jan 2, 1975"], kept: ["knee pain"] },
  { input: "dob 21st March 2001 acne", gone: ["21st March 2001"], kept: ["acne"] },
];

// Known names: case, transliteration and Hinglish.
const nameCases: Case[] = [
  { input: "Ramesh c/o fever 3d", gone: ["Ramesh"], kept: ["fever"] },
  { input: "RAMESH SHARMA came with cough", gone: ["RAMESH", "SHARMA"], kept: ["cough"] },
  { input: "rameshji ko bukhar hai", kept: ["bukhar"] },
  { input: "pt ramesh sarma, k/c/o T2DM", gone: ["ramesh", "sarma"], kept: ["T2DM"] },
  { input: "Rmesh? no - Ramessh kumar, cough 2d", gone: ["Ramessh", "kumar"], kept: ["cough"] },
  { input: "mr. sharmaa with his mother sunita", gone: ["sharmaa", "sunita"] },
  { input: "Sunitha devi (mother) says vomiting x2", gone: ["Sunitha", "devi"], kept: ["vomiting"] },
  { input: "Suneeta brought the child, loose motions 3d", gone: ["Suneeta"], kept: ["loose motions"] },
  { input: "seen by dr priti verma", gone: ["priti", "verma"] },
  { input: "dr preeti varma advised ORS", gone: ["preeti", "varma"], kept: ["ORS"] },
  { input: "Dr. Preety Vermaa review in 1 week", gone: ["Preety", "Vermaa"], kept: ["review in 1 week"] },
  { input: "f/u at sunrise family clinic", gone: ["sunrise", "family"], kept: ["f/u"] },
  { input: "Sunrize clinic lab report normal", gone: ["Sunrize"], kept: ["lab report normal"] },
  { input: "Ramesh bhai ka BP 150/90 hai, adv salt kam", gone: ["Ramesh"], kept: ["150/90", "salt"] },
  { input: "Sharma ji ko sugar hai, FBS 160", gone: ["Sharma"], kept: ["FBS 160"] },
  { input: "beta of ramesh, c/o ear pain", gone: ["ramesh"], kept: ["ear pain"] },
  { input: "patient Kumaar complains of chest pain", gone: ["Kumaar"], kept: ["chest pain"] },
  { input: "RK Sharma - knee pain both sides", gone: ["Sharma"], kept: ["knee pain"] },
  { input: "Ramesh ki maa Sunita ne bataya ki khansi hai", gone: ["Ramesh", "Sunita"], kept: ["khansi"] },
  { input: "Shri Ramesh Kumar, 45 M, c/o back pain", gone: ["Ramesh", "Kumar"], kept: ["back pain", "45 M"] },
  { input: "ramesh_sharma came alone", gone: ["sharma"] },
  { input: "Sharma, Ramesh - cough", gone: ["Sharma", "Ramesh"], kept: ["cough"] },
  { input: "Mrs Sunita Devi, guardian, consent taken", gone: ["Sunita", "Devi"], kept: ["consent taken"] },
  { input: "Dr Verma ne dekha, adv x-ray", gone: ["Verma"], kept: ["x-ray"] },
  { input: "referred from Sunrise to district hospital", gone: ["Sunrise"], kept: ["district hospital"] },
  { input: "रमेश ji, c/o fever (Ramesh)", gone: ["Ramesh"], kept: ["fever"] },
  { input: "patient: R. Sharma. complaint: cough", gone: ["Sharma"], kept: ["cough"] },
  { input: "rAmEsH says pain is better", gone: ["rAmEsH"], kept: ["pain is better"] },
];

// 12B-05a (adversarial H-1, M-1; review 4): separators, format characters, other scripts' digits, suffixes, short and Devanagari names.
const SHORT_KNOWN: KnownIdentifiers = { names: [{ kind: "PATIENT", value: "Om Prakash" }, { kind: "GUARDIAN", value: "रमेश" }], numbers: [] };
const hardened: Array<Case & { known?: KnownIdentifiers }> = [
  { input: "call 98123/45678 for reports", gone: ["98123/45678"] },
  { input: "call 98123,45678 please", gone: ["98123,45678"] },
  { input: "mob 98123  45678 (two spaces)", gone: ["98123  45678"] },
  { input: "mob (98123) 45678", gone: ["98123"] },
  { input: "mob 98123 – 45678", gone: ["98123 – 45678"] },
  { input: "mob 98123\u200b45678 copied", gone: ["98123\u200b45678", "9812345678"] },
  { input: "mob ९८१२३४५६७८ hindi digits", gone: ["९८१२३४५६७८", "9812345678"] },
  { input: "mob ９８１２３４５６７８ full width", gone: ["９８１２３４５６７８", "9812345678"] },
  { input: "aadhaar 2345/6789/0123", gone: ["2345/6789/0123"] },
  { input: "aadhaar 2345_6789_0123", gone: ["2345_6789_0123"] },
  { input: "account 4567/8901/2345/67 ref", gone: ["4567/8901/2345/67"], blocked: "any" },
  { input: "Rameshji ko bukhar", gone: ["Rameshji"], kept: ["bukhar"] },
  { input: "Sharmaji said cough better", gone: ["Sharmaji"], kept: ["cough better"] },
  { input: "Om c/o fever", gone: ["Om"], kept: ["fever"], known: SHORT_KNOWN },
  { input: "father रमेश says vomiting", gone: ["रमेश"], kept: ["vomiting"], known: SHORT_KNOWN },
];

// Ten-digit runs that are not a known format: blocked.
const blockedCases: Case[] = [
  { input: "ref 12345678901 lab", blocked: true },
  { input: "acct 1234 5678 9012 34", blocked: "any", gone: ["1234 5678 9012 34"] },
  { input: "card 4111-1111-1111-1111", blocked: "any", gone: ["4111-1111-1111-1111"] },
  { input: "uhid 99887766554433", blocked: "any", gone: ["99887766554433"] },
  { input: "policy no 5555555555 5", blocked: true },
  { input: "id 1.2.3.4.5.6.7.8.9.0", blocked: true },
];

// Clinical text that must pass through unchanged (no false positives on everyday OPD shorthand).
const cleanCases: Case[] = [
  "c/o fvr x3d, cough x2d",
  "o/e throat congested, chest clear, BP 130/80, pulse 88",
  "adv tab PCM 500 SOS fever 1-0-1 x5d",
  "k/c/o T2DM x5 yrs on metformin 500 BD",
  "HbA1c 8.4%, FBS 165, PPBS 240",
  "temp 101.2 F spo2 97",
  "sir dard 2 din se, ulti nahi",
  "pet dard, loose motions 4 times today",
  "ht 165 wt 72 bmi 26.4",
  "f/u 1 wk, repeat CBC",
  "adv steam inhalation BD, warm saline gargles",
  "LMP 10 days back, regular cycles",
  "c/o pain abdomen since morning",
  "RS: AEBE, no added sounds; CVS: S1S2 normal",
  "Hb 11.2 TLC 8200",
].map((input) => ({ input, kept: [input] }));

const CORPUS: Case[] = [...phoneCases, ...storedCases, ...typedCases, ...nameCases, ...blockedCases, ...cleanCases];

describe("pseudonymise corpus (L1, AI §4.2)", () => {
  it("has at least 100 synthetic strings", () => {
    expect(CORPUS.length).toBeGreaterThanOrEqual(100);
  });

  it.each(CORPUS.map((c, i) => [i, c] as const))("case %i", (_i, c) => {
    const out = pseudonymise(c.input, KNOWN);
    const lower = out.text.toLowerCase();
    for (const g of c.gone ?? []) expect(lower, `"${g}" must be removed from "${c.input}" (got "${out.text}")`).not.toContain(g.toLowerCase());
    for (const k of c.kept ?? []) expect(out.text, `"${k}" must survive in "${c.input}"`).toContain(k);
    if (c.blocked !== "any") expect(out.blocked).toBe(c.blocked === true);
    // Whatever survived never contains a 10+ digit run unless it is blocked.
    if (!out.blocked) expect(hasDigitRun(out.text)).toBe(false);
  });

  it.each(hardened.map((c, i) => [i, c] as const))("hardened case %i", (_i, c) => {
    const out = pseudonymise(c.input, c.known ?? KNOWN);
    // Blocked = nothing is sent (the gateway refuses the call); otherwise every identifier is gone from what would be sent.
    if (out.blocked) return;
    const lower = out.text.toLowerCase();
    for (const g of c.gone ?? []) expect(lower, `"${g}" must be removed from "${c.input}" (got "${out.text}")`).not.toContain(g.toLowerCase());
    for (const k of c.kept ?? []) expect(out.text).toContain(k);
    expect(hasDigitRun(out.text)).toBe(false);
  });

  it("an unknown 12-digit number in any separator blocks (nothing sent)", () => {
    for (const s of ["aadhaar 2345/6789/0123", "aadhaar 2345_6789_0123", "account 4567/8901/2345/67"]) expect(pseudonymise(s, KNOWN).blocked).toBe(true);
  });

  it("clinical numbers next to each other do not block (BP, pulse, temperature with words between)", () => {
    expect(pseudonymise("BP 130/84, pulse 88, temp 100.4, spo2 97, FBS 165", KNOWN).blocked).toBe(false);
  });

  it("restore puts the originals back for display only", () => {
    const input = "Ramesh c/o fever, call 9876543210";
    const out = pseudonymise(input, KNOWN);
    expect(out.text).toBe("[PATIENT] c/o fever, call [PHONE_1]");
    expect(restore(out.text, out.restoreMap)).toBe(input);
  });

  it("titles and short tokens are never matched on their own", () => {
    const out = pseudonymise("dr advised rest; mr to review", { names: [{ kind: "DOCTOR", value: "Dr. Al" }], numbers: [] });
    expect(out.text).toBe("dr advised rest; mr to review");
  });

  it("a short name keeps its final vowel (Sita is not 'sit')", () => {
    const re = new RegExp(`^${transliterationPattern("Sita")}$`, "i");
    expect(re.test("Seeta")).toBe(true);
    expect(re.test("sit")).toBe(false);
  });
});
