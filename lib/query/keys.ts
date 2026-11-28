/**
 * Query keys (V2-09e 09E-03, R-14): the only place a key is built. A key starts with the clinic's id (so a key of one clinic can never
 * match a query of another) and holds ids and modes only, never a name, a search text or a date of birth: a key is logged by tools and
 * shown in devtools-like views, and it must never carry PHI.
 */
import type { TodayMode } from "@/features/today/schema";

export type QueryKey = readonly [tenantId: string, ...rest: readonly string[]];

/** The clinic domains each screen's queries depend on (09E-04, R-18): `meta.domains` of the query; a newer version of one of them re-reads it. */
export const queryDomains = {
  /** The board shows visits (schedule, status), queue tokens and vitals (queue) and invoices and payments (billing). */
  today: ["queue", "schedule", "billing"],
  /** The Schedule's range (09E-12): visits, blocks, waitlist and slots (schedule) and visit statuses (queue). */
  schedule: ["schedule", "queue"],
  /** The session bootstrap (09E-13, R-13): the clinic's name and zone, the doctor directory, the Rx print display fields, the user's role and name. */
  bootstrap: ["settings"],
} as const satisfies Record<string, readonly ("schedule" | "queue" | "billing" | "settings")[]>;

export const queryKeys = {
  /** Every query of one clinic (used to drop them all). */
  clinic: (tenantId: string) => [tenantId] as const,
  /** Today's board for one mode: `[tenantId, "today", mode]`. */
  today: (tenantId: string, mode: TodayMode) => [tenantId, "today", mode] as const,
  /** The consult's own data for one visit (09E-05, R-8): the doctor's lists, macros and what ranks them. Ids only. */
  consult: (tenantId: string, visitId: string) => [tenantId, "consult", visitId] as const,
  /** Every Today query of the clinic (a signal or a resume invalidates this prefix). */
  todayAll: (tenantId: string) => [tenantId, "today"] as const,
  /** The Schedule of a range of clinic dates (09E-12, R-10): `[tenantId, "schedule", from, to, "slots" | "counts"]`. Dates and a mode only. */
  scheduleRange: (tenantId: string, from: string, to: string, withSlots: boolean) => [tenantId, "schedule", from, to, withSlots ? "slots" : "counts"] as const,
  /** Every Schedule range of the clinic. */
  scheduleAll: (tenantId: string) => [tenantId, "schedule"] as const,
  /** The session bootstrap of the clinic (09E-13, R-13): `[tenantId, "bootstrap"]`. One per clinic, never shared between clinics. */
  bootstrap: (tenantId: string) => [tenantId, "bootstrap"] as const,
  /** Sign & Bill's context of one visit (V2-10 10-02, D-10): read each time the sheet opens, never held after it closes. Ids only. */
  signAndBill: (tenantId: string, visitId: string) => [tenantId, "sign-and-bill", visitId] as const,
  /** The checkout drawer's bill of one visit (V2-10 10-03): read when the drawer opens, written from the line commands' answers, dropped when it closes. Ids only. */
  checkout: (tenantId: string, visitId: string) => [tenantId, "checkout", visitId] as const,
  /** The invoice sheet of one bill (V2-10 10-04): read when the sheet opens, written from the corrections' answers, dropped when it closes. Ids only. */
  invoiceSheet: (tenantId: string, invoiceId: string) => [tenantId, "invoice-sheet", invoiceId] as const,
} satisfies Record<string, (...args: never[]) => QueryKey>;

declare module "@tanstack/react-query" {
  interface Register {
    /**
     * `domains`: the clinic domains (schedule, queue, billing, settings) a query depends on (`queryDomains`); the live core (09E-04) re-reads or removes the query when a newer version of one arrives.
     * `live`: the query is a live view and is refreshed when the app resumes (the shell's resume hook).
     * `passive` (09E-13): held for the session (the bootstrap), not a screen's: it never makes the channel's join ask the server on its own.
     */
    queryMeta: { domains?: readonly ("schedule" | "queue" | "billing" | "settings")[]; live?: boolean; passive?: boolean };
  }
}
