/**
 * CLQ-43: a patient's address as one line of text. `patients.address` is structured JSON (`{ line1, city, state, pincode }`, V2 registration); a legacy
 * row may hold a plain string. Anything else gives `null`. Pure: safe for screens and server-rendered documents (a PDF must never be handed the object:
 * React refuses an object as a child, which failed every referral letter of a patient with an address).
 */
const PARTS = ["line1", "line2", "city", "state", "pincode"] as const;

export function patientAddressText(address: unknown): string | null {
  if (typeof address === "string") return address.trim() || null;
  if (!address || typeof address !== "object" || Array.isArray(address)) return null;
  const record = address as Record<string, unknown>;
  const text = PARTS.map((k) => record[k])
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim())
    .join(", ");
  return text || null;
}
