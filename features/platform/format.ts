import { formatINR } from "@/lib/money/format";

/**
 * V2-13c: dates on the platform portal, in IST (the platform's zone, SUB §10.3): "24 Nov 2026" or "24 Nov 2026, 10:00 am".
 */
const DATE = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
const DATE_TIME = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export function formatPlatformDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : DATE.format(d);
}

export function formatPlatformDateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : DATE_TIME.format(d);
}

/** Paise as rupees through the shared formatter (DESIGN_SYSTEM §7.7): 176882 → "₹1,768.82". */
export function formatPaise(paise: number): string {
  return formatINR(paise);
}
