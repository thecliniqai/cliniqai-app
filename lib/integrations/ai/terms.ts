/**
 * The clinic-facing AI texts (AI-17, 12B-PLAN D-9; AI_STRATEGY §3.2 items 5-7, §4.4 disclaimer and intended use, §5.3 Preview labelling; PO-12
 * delegation: Claude-drafted, the PO accepts or changes them, PO action 12B-P5). Pure strings with a version: the owner's acceptance stores
 * `AI_TERMS_VERSION` (`set_ai_opt_in`), so a change of wording is a new version and a new acceptance.
 */

export const AI_TERMS_VERSION = "ai-terms-v1";

/** AI §5.3 (PO-21): the Preview chip and its note, on every AI surface during the trial. No price, meter or upsell anywhere near it. */
export const AI_PREVIEW_LABEL = "Preview";
export const AI_PREVIEW_NOTE = "AI features are in preview and not yet offered as a paid product.";

/** AI §4.4: the static disclaimer (never model-generated). */
export const AI_DISCLAIMER = "AI drafts can be wrong. You are responsible for the clinical record.";

/** AI §4.4 (CDSCO / MDR 2017 intended use). */
export const AI_INTENDED_USE = "The AI Scribe is a documentation aid. It does not diagnose, treat or recommend therapy.";

/** Rule H2: the label on every draft. */
export const AI_DRAFT_LABEL = "AI draft — review before saving";

/** The AI terms the owner accepts (version AI_TERMS_VERSION). Each entry is one paragraph. */
export const AI_TERMS: readonly { heading: string; body: string }[] = [
  {
    heading: "What the AI Scribe does",
    body: `${AI_INTENDED_USE} A doctor types short consultation notes; the Scribe suggests a structured draft of complaints, examination and advice. Nothing is saved to the patient's record until the doctor accepts a section, and the doctor can edit or discard every suggestion.`,
  },
  {
    heading: "Preview",
    body: `${AI_PREVIEW_NOTE} It is free while it is a preview. It may change or be switched off at any time without notice, and drafts may be unavailable when the service is busy or down.`,
  },
  {
    heading: "Where the data goes",
    body: "Before anything is sent, clinicOS removes the patient's name, the names of the guardian, doctor and clinic, phone numbers, Aadhaar, ABHA and other ID numbers, e-mail addresses, PIN codes and dates of birth from the text, and refuses to send text that still contains a long number. What is sent is the shortened notes and the patient's age, sex, vitals and known conditions. It is processed by Google Cloud Vertex AI in the Mumbai region (asia-south1), under Google's terms for business customers: Google does not use it to train its models. clinicOS does not store the notes sent or the draft returned; it keeps only technical records (time, model, size, outcome) for 90 days.",
  },
  {
    heading: "Abuse monitoring (residual risk)",
    body: "Google may keep the de-identified text of a request for up to 90 days to detect abuse of its service, unless zero data retention has been granted to clinicOS. Where Google keeps that record is not confirmed. Because identifiers are removed before sending, such a record should not identify a patient, but de-identified clinical text is still personal data under the DPDP Act 2023.",
  },
  {
    heading: "Dictation on your device",
    body: "If you use your phone's or computer's own voice typing (for example the microphone on the keyboard), that is a feature of your device, not of clinicOS. Its provider's terms apply to the audio, and clinicOS has no control over it.",
  },
  {
    heading: "Your responsibilities as the clinic",
    body: `${AI_DISCLAIMER} Inform your patients that AI drafting may be used for their notes (the notice below is shown at registration) and record an objection when a patient asks: the Scribe is then not available on that patient's visits. Do not type identifiers into the notes.`,
  },
  {
    heading: "Turning it off",
    body: "The clinic owner can turn the Scribe off here at any time. Drafts already accepted stay part of the record, with a mark that they came from an AI draft.",
  },
];

/** AI §4.6 (patient objection) and §3.2 item 7: the notice shown at registration (QuickRegister) and in the clinic's privacy notice. */
export const AI_PATIENT_NOTICE =
  "An AI tool may help the doctor write notes. Names and phone numbers are removed first, and it runs in India. You can ask the clinic not to use AI for your records.";

/** The label of the patient's objection (registration form and the consult's patient header). */
export const AI_OBJECTION_LABEL = "Patient does not want AI used on their records";

/** The AI settings page (12B-02, D-9): its title and the opt-in controls. */
export const AI_SETTINGS_TITLE = "AI (Preview)";
export const AI_OPT_IN_BUTTON = "I accept and turn on";
export const AI_OPT_OUT_BUTTON = "Turn off";
export const AI_STATUS_ON = "AI drafting is on for this clinic.";
export const AI_STATUS_OFF = "AI drafting is off for this clinic.";
export const AI_NOT_AVAILABLE = "AI drafting is not available for this clinic.";
export const AI_OWNER_ONLY = "Only the clinic owner can turn AI drafting on or off.";

/** The consult's Accept outcomes (12B-05a): a refusal takes the text back; the rest leave it in the notes, not yet saved. */
export const AI_ACCEPT_REFUSED = "This AI draft can no longer be accepted. Your notes are unchanged.";
export const AI_ACCEPT_NOTICE: Readonly<Record<string, string>> = {
  offline: "Added to your notes. It will be saved when you are back online.",
  conflict: "Added to your notes. This consultation was changed elsewhere: choose which version to keep.",
  invalid: "Added to your notes. A value elsewhere is out of range (marked in red).",
  pending: "Added to your notes. Saving did not finish yet; it will be retried.",
};
