/**
 * CLQ-13 B1: the "Finish setup" list's per-clinic "Hide" preference (the value of the `clinicos.pref.finishSetupHidden` device preference).
 */
/** At most this many clinics are remembered as hidden on one device (the oldest drops out). */
const MAX_HIDDEN = 20;

/**
 * The clinic's mark in the preference: an 8-hex FNV-1a hash of the clinic id, so the stored value is not an identifier (PWA_STRATEGY D-3:
 * localStorage holds only non-identifying preferences). A collision only hides another clinic's list on this one device: harmless.
 */
export function clinicMark(tenantId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < tenantId.length; i++) {
    h ^= tenantId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Whether the stored preference value hides this clinic's list ("1" was the device-wide value of the first build: it hides nothing now). */
export function isHiddenFor(value: string | null, tenantId: string): boolean {
  if (!value) return false;
  return value.split(",").includes(clinicMark(tenantId));
}

/** The preference value with this clinic's list hidden (deduplicated, the newest last, at most MAX_HIDDEN marks). */
export function withHidden(value: string | null, tenantId: string): string {
  const mark = clinicMark(tenantId);
  const marks = (value ?? "").split(",").filter((m) => /^[0-9a-f]{8}$/.test(m) && m !== mark);
  return [...marks, mark].slice(-MAX_HIDDEN).join(",");
}
