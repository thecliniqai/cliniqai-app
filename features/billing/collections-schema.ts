import { z } from "zod";
import { clinicDateText, clockOf, isYmd } from "@/lib/datetime";
import { formatClinicTime } from "@/lib/datetime/format";
import type { KeysetCursor } from "@/lib/pagination/keyset";
import type { Versions } from "@/lib/live/domains";

/**
 * The collections register's shapes (V2-10 10-05, D-13): the URL filters, the database answer of `public.billing_collections` (migrations 000144, 000145) and the
 * paise form the screens use. Shared by the server page, the CSV route and the client register (no server-only import here).
 */
export const COLLECTION_METHODS = ["cash", "upi", "card"] as const;
export const COLLECTION_KINDS = ["payment", "refund"] as const;
export const COLLECTION_STATUSES = ["issued", "paid", "cancelled", "void"] as const;
/** The longest range the register reads (T-10-08; the database refuses more). */
export const COLLECTIONS_MAX_DAYS = 92;
export const COLLECTIONS_PAGE_SIZE = 50;

const ymd = z.string().refine((v) => isYmd(v), "date");

/** The register's URL parameters, in the order they are written (`lib/pagination/url-filters.ts`). */
export const COLLECTION_FILTER_SPEC = {
  from: ymd,
  to: ymd,
  method: z.enum(COLLECTION_METHODS),
  kind: z.enum(COLLECTION_KINDS),
  status: z.enum(COLLECTION_STATUSES),
  doctor: z.string().guid(),
} as const;

export type CollectionMethod = (typeof COLLECTION_METHODS)[number];

export interface CollectionsQuery {
  from?: string;
  to?: string;
  method?: CollectionMethod;
  kind?: (typeof COLLECTION_KINDS)[number];
  status?: (typeof COLLECTION_STATUSES)[number];
  doctor?: string;
  cursor?: KeysetCursor | null;
  limit?: number;
  /** Also read the bills created in the range (the daily summary). */
  summary?: boolean;
}

const money = z.union([z.number(), z.string()]);
const cursorRow = z.object({ at: z.string(), id: z.string().guid(), dir: z.enum(["next", "prev"]) }).nullable();
const methodTotals = z.object({ collected: money, refunded: money, net: money });

/** The database answer (numeric rupees as JSON numbers). */
export const collectionsRowSchema = z.object({
  range: z.object({ from: z.string(), to: z.string() }),
  versions: z.record(z.string(), z.number()).nullable(),
  rows: z.array(
    z.object({
      id: z.string().guid(),
      kind: z.enum(["payment", "refund", "void"]),
      at: z.string(),
      amount: money,
      method: z.enum(COLLECTION_METHODS),
      reference: z.string().nullable(),
      invoice_id: z.string().guid(),
      invoice_number: z.string(),
      invoice_status: z.string(),
      patient_name: z.string().nullable(),
      doctor_id: z.string().guid().nullable(),
      doctor_name: z.string().nullable(),
    }),
  ),
  next_cursor: cursorRow,
  prev_cursor: cursorRow,
  // Null only when asked not to compute them (`totals: false`, the CSV's later pages; 10-06).
  totals: z
    .object({
      count: z.number(),
      collected: money,
      refunded: money,
      net: money,
      by_method: z.object({ cash: methodTotals, upi: methodTotals, card: methodTotals }),
    })
    .nullable(),
  invoices: z.object({ count: z.number(), billed: money, outstanding: money }).nullable(),
});

export interface CollectionRow {
  id: string;
  /** `refund` and `void` rows carry a negative amount (the money returned). */
  kind: "payment" | "refund" | "void";
  at: string;
  amountPaise: number;
  method: CollectionMethod;
  reference: string | null;
  invoiceId: string;
  invoiceNumber: string;
  invoiceStatus: string;
  patientName: string;
  doctorId: string | null;
  doctorName: string | null;
}

export interface MethodTotals {
  collectedPaise: number;
  refundedPaise: number;
  netPaise: number;
}

export interface CollectionsPage {
  range: { from: string; to: string };
  versions: Versions | null;
  rows: CollectionRow[];
  nextCursor: KeysetCursor | null;
  prevCursor: KeysetCursor | null;
  totals: MethodTotals & { count: number; byMethod: Record<CollectionMethod, MethodTotals> };
  /** Only with `summary`: the bills created in the range. */
  invoices: { count: number; billedPaise: number; outstandingPaise: number } | null;
}

export const COLLECTIONS_MESSAGES = {
  FORBIDDEN: "You do not have permission to view collections.",
  RANGE: `Choose a date range of ${COLLECTIONS_MAX_DAYS} days or less, with the start before the end.`,
  FAILED: "Collections could not be loaded. Try again.",
} as const;

export const KIND_LABEL: Record<CollectionRow["kind"], string> = { payment: "Payment", refund: "Refund", void: "Void refund" };
export const METHOD_LABEL: Record<CollectionMethod, string> = { cash: "Cash", upi: "UPI", card: "Card" };

/** "10 Jun 2026, 10:00 am" in the clinic's zone (never the process's or the browser's). */
export function movementTimeText(at: string, tz: string): string {
  const { hour, minute } = clockOf(at, tz);
  return `${clinicDateText(at, tz)}, ${formatClinicTime(`${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`)}`;
}
