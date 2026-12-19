/**
 * Template Positional Variable Mapping & Parameter Sanitization Engine
 * 
 * Maps pre-approved WhatsApp templates to MSG91's positional components
 * schema (`body_1`, `body_2`, `button_1`), normalizing caller parameter aliases
 * and enforcing Meta's parameter validation constraints.
 * 
 * Traceability: REQ-reminders-notifications, T-05.1-01, T-05.1-02
 */
// The JSON itself, not ./index (which re-exports this module): no import cycle.
import templatesJson from "./whatsapp-templates.json";

export interface TemplatePositionalConfig {
  body: string[];
  button_1?: string;
}

export interface ComponentItem {
  type: "text";
  /** Only on a dynamic URL button (`button_1`): MSG91's `subtype`, always "url". */
  subtype?: "url";
  value: string;
}

export type TemplateComponents = Record<string, ComponentItem>;

/**
 * Positional mapping dictionary for the pre-approved WhatsApp templates.
 */
export const TEMPLATE_POSITIONAL_MAP: Record<string, TemplatePositionalConfig> = {
  appointment_booked: {
    body: ["patient_name", "doctor_name", "clinic_name", "appointment_time"],
  },
  appointment_rescheduled: {
    body: ["patient_name", "doctor_name", "clinic_name", "new_appointment_time"],
  },
  appointment_cancelled: {
    body: ["patient_name", "clinic_name", "cancellation_reason"],
  },
  // V2-12A 12A-04 (000162): the five parameters of the reminder, in the order of the template text.
  appointment_reminder: {
    body: ["patient_name", "clinic_name", "appointment_date", "appointment_time", "doctor_name"],
  },
  prescription_ready: {
    body: ["patient_name", "doctor_name", "clinic_name"],
    button_1: "token",
  },
  lab_report_uploaded: {
    body: ["patient_name", "test_name", "clinic_name"],
    button_1: "token",
  },
  referral_letter_issued: {
    body: ["patient_name", "doctor_name", "referred_to_name", "clinic_name"],
    button_1: "token",
  },
  receipt_issued: {
    body: ["patient_name", "invoice_number", "amount_inr", "clinic_name"],
    button_1: "token",
  },
  consultation_documents: {
    body: ["patient_name", "doctor_name", "clinic_name", "amount_inr", "invoice_number"],
    button_1: "token",
  },
  follow_up_due: {
    body: ["patient_name", "doctor_name", "clinic_name"],
  },
  pediatric_vaccine_due: {
    body: ["child_name", "vaccine_name", "due_date", "clinic_name"],
  },
  balance_due_reminder: {
    body: ["patient_name", "balance_amount_inr", "invoice_number", "clinic_name"],
  },
};

/**
 * Caller parameter alias dictionary mapping real caller parameter names
 * from `features/* /actions.ts` into standard template variables.
 */
export const PARAMETER_ALIASES: Record<string, string[]> = {
  patient_name: ["patient_name", "patientName", "child_name", "childName", "patient"],
  doctor_name: ["doctor_name", "doctorName", "doctor"],
  clinic_name: ["clinic_name", "clinicName", "clinic"],
  appointment_time: ["appointment_time", "appointmentTime", "date_time", "dateTime", "time"],
  new_appointment_time: [
    "new_appointment_time",
    "new_date_time",
    "newDateTime",
    "new_appointment_date_time",
    "rescheduled_time",
    "appointment_time",
    "date_time",
  ],
  cancellation_reason: ["cancellation_reason", "reason", "cancel_reason"],
  test_name: ["test_name", "document_title", "documentTitle", "test_type", "report_name", "lab_test"],
  referred_to_name: ["referred_to_name", "specialist_name", "specialistName", "referred_doctor", "specialist"],
  invoice_number: ["invoice_number", "invoiceNumber", "invoice_no", "receipt_number"],
  amount_inr: ["amount_inr", "amount", "total_amount", "amountInr"],
  balance_amount_inr: ["balance_amount_inr", "balance_amount", "amount", "balance"],
  child_name: ["child_name", "childName", "patient_name", "patient"],
  vaccine_name: ["vaccine_name", "vaccineName", "vaccine"],
  due_date: ["due_date", "dueDate", "date"],
  token: [
    "token",
    "document_url",
    "documentUrl",
    "url",
    "share_url",
    "link_url",
    "prescription_url",
    "receipt_url",
  ],
};

/**
 * Safe default fallbacks for mandatory Meta parameters.
 */
export const DEFAULT_PARAMETER_FALLBACKS: Record<string, string> = {
  patient_name: "Patient",
  doctor_name: "Doctor",
  clinic_name: "Clinic",
  child_name: "Child",
  cancellation_reason: "Schedule change",
  amount_inr: "0",
  balance_amount_inr: "0",
};

/**
 * Sanitizes template parameters to comply with Meta WABA validation:
 * - Strips newlines and carriage returns.
 * - Collapses consecutive whitespace to a single space and trims.
 * - Enforces Meta maximum length envelopes (1024 for body, 60 for header, 128 for button URL).
 * - Supplies deterministic fallback string if resulting parameter is empty.
 */
export function sanitizeTemplateParameter(
  val: unknown,
  fallback = "-",
  maxLength = 1024
): string {
  if (val === null || val === undefined) {
    return fallback;
  }
  let str = String(val);
  // Strip carriage returns and newlines, replacing with space
  str = str.replace(/[\r\n]+/g, " ");
  // Collapse whitespace
  str = str.replace(/\s+/g, " ").trim();
  if (!str) {
    return fallback;
  }
  if (str.length > maxLength) {
    return str.slice(0, maxLength);
  }
  return str;
}

export const sanitizeParameter = sanitizeTemplateParameter;

/**
 * Extracts the trailing document token from full or relative URLs:
 * e.g. "https://app.thecliniqai.com/r/rx-token-7a8f" -> "rx-token-7a8f"
 * e.g. "/r/rx-token-7a8f" -> "rx-token-7a8f"
 * e.g. "rx-token-7a8f" -> "rx-token-7a8f"
 */
export function extractUrlToken(urlOrToken: string): string {
  if (!urlOrToken || typeof urlOrToken !== "string") {
    return "-";
  }
  const trimmed = urlOrToken.trim();
  if (!trimmed) {
    return "-";
  }

  // Handle full HTTP / HTTPS URLs
  try {
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
      const parsed = new URL(trimmed);
      const segments = parsed.pathname.split("/").filter(Boolean);
      const last = segments[segments.length - 1];
      if (last) {
        return sanitizeTemplateParameter(last, "-", 128);
      }
    }
  } catch {
    // Fall back to regex
  }

  // Handle path with /r/ or /share/ or /
  const match = trimmed.match(/(?:\/r\/|\/share\/|\/)?([a-zA-Z0-9_\-\.]+)(?:[?#].*)?$/);
  if (match && match[1]) {
    return sanitizeTemplateParameter(match[1], "-", 128);
  }

  return sanitizeTemplateParameter(trimmed.replace(/[?#].*$/, ""), "-", 128);
}

export const extractDocumentToken = extractUrlToken;

/**
 * A message's doctor name as the platform builds it (`private.doctor_display_name`, `doctorDisplayName`) already starts
 * with "Dr.". A leading "Dr." / "Dr " (repeated or not, any case) is matched as SQL matches it (`dr.%`, `dr %`), so a
 * name such as "Drew" is never cut.
 */
const DOCTOR_PREFIX = /^\s*dr(?:\.\s*|\s+)/i;

/** The name without any leading "Dr." prefix ("Dr. Dr. Aditi Rao" -> "Aditi Rao"); empty when nothing else is left. */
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

/** The name with exactly one "Dr. " prefix; an unnamed fallback ("Doctor", "your doctor") is kept as it is. */
export function withDoctorPrefix(name: string): string {
  const bare = stripDoctorPrefix(name);
  if (!bare || UNNAMED_DOCTOR.has(bare.toLowerCase())) return bare || name.trim();
  return `Dr. ${bare}`;
}

/**
 * Per template, the 1-based body positions the approved text already prefixes with "Dr. " (`Dr. {{2}}`), read from
 * whatsapp-templates.json (the text submitted to Meta), so a wording change is followed without touching this file.
 */
export const DOCTOR_PREFIXED_POSITIONS: Readonly<Record<string, ReadonlySet<number>>> = Object.fromEntries(
  (templatesJson as Array<{ template_name: string; components: Array<{ type: string; text?: string }> }>).map((t) => {
    const body = t.components.find((c) => c.type === "BODY")?.text ?? "";
    const positions = new Set<number>();
    for (const m of body.matchAll(/\bDr\.\s*\{\{(\d+)\}\}/g)) positions.add(Number(m[1]));
    return [t.template_name, positions];
  })
);

/**
 * The one place a doctor name is fitted to the template text: a position written "Dr. {{n}}" gets the bare name (never
 * "Dr. Dr. X"); a `doctor_name` position without that prefix in the text (appointment_reminder: "with {{5}}") gets the
 * prefixed name. Callers may send either form.
 */
function fitDoctorName(templateName: string, position: number, key: string, value: string): string {
  if (DOCTOR_PREFIXED_POSITIONS[templateName]?.has(position)) return stripDoctorPrefix(value);
  if (key === "doctor_name") return withDoctorPrefix(value);
  return value;
}

/**
 * {@link fitDoctorName} by parameter key: the doctor name fitted to `templateName`'s text at the position `key` fills. A template
 * or key not in {@link TEMPLATE_POSITIONAL_MAP} falls back to the key rule alone (`doctor_name` gets exactly one "Dr. ").
 * The SMS fallbacks use it with their WhatsApp template (`lib/messaging/templates/sms.ts`).
 */
export function fitDoctorNameFor(templateName: string, key: string, value: string): string {
  const position = (TEMPLATE_POSITIONAL_MAP[templateName]?.body.indexOf(key) ?? -1) + 1;
  return fitDoctorName(templateName, position, key, value);
}

/**
 * Resolves parameter value from input dictionary using canonical key and alias fallbacks.
 */
export function resolveParameterValue(
  canonicalKey: string,
  params: Record<string, unknown>
): unknown {
  if (params[canonicalKey] !== undefined && params[canonicalKey] !== null && String(params[canonicalKey]).trim() !== "") {
    return params[canonicalKey];
  }

  const aliases = PARAMETER_ALIASES[canonicalKey] || [];
  for (const alias of aliases) {
    if (params[alias] !== undefined && params[alias] !== null && String(params[alias]).trim() !== "") {
      return params[alias];
    }
  }

  return undefined;
}

/**
 * Builds the positional `components` dictionary required by MSG91's `template-bulk` endpoint.
 *
 * @param templateName The registered template name
 * @param params Key-value parameter dictionary supplied by caller
 * @returns Record mapping `body_1`, `body_2`, ..., `button_1` to { type, value }
 */
export function buildPositionalComponents(
  templateName: string,
  params: Record<string, unknown>
): TemplateComponents {
  const config = TEMPLATE_POSITIONAL_MAP[templateName];
  if (!config) {
    // Non-catalogue template: return empty components
    return {};
  }

  const components: TemplateComponents = {};

  // Map body positional parameters (body_1, body_2, ...)
  config.body.forEach((key, idx) => {
    const rawVal = resolveParameterValue(key, params);
    const fallback = DEFAULT_PARAMETER_FALLBACKS[key] || "-";
    const fitted = rawVal === undefined ? undefined : fitDoctorName(templateName, idx + 1, key, String(rawVal));
    const sanitized = sanitizeTemplateParameter(fitted, fallback, 1024);
    components[`body_${idx + 1}`] = {
      type: "text",
      value: sanitized,
    };
  });

  // Map dynamic CTA button parameter (button_1)
  if (config.button_1) {
    const rawButtonVal = resolveParameterValue(config.button_1, params);
    const token = extractUrlToken(rawButtonVal ? String(rawButtonVal) : "");
    // MSG91 bulk API: a dynamic URL button is `{ subtype: "url", type: "text", value }`. Meta rejects
    // `type: "url"` (parameter type enum, error 100), so every button template failed on 2026-12-19.
    components.button_1 = {
      subtype: "url",
      type: "text",
      value: token,
    };
  }

  return components;
}

export const mapTemplateParameters = buildPositionalComponents;
