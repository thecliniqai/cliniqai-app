/**
 * V2-09e 09E-01 (R-2, R-4): the latency budgets, one row per measure. The lane (`page-latency.spec.ts`, `npm run perf:latency`) measures every row
 * with 300 ms added to every Supabase call; the PR lane's request-budget spec reads its ceilings from here too.
 *
 * - `maxCalls` and `maxDepth` BLOCK (deterministic): a sample whose Supabase calls exceed `maxCalls`, or whose round-trip depth exceeds `maxDepth`,
 *   fails. They start at the measured baseline (`latency-ceilings.json`, written from the baseline lane's JSON by `scripts/perf/latency-ceilings.mjs`;
 *   never typed) and each plan lowers its rows in the commit that meets the target. Raising one is a PO question.
 * - `maxWaitedCalls` and `maxWaitedDepth` BLOCK too: the calls the person waited for (see {@link CeilingSource}), for the core screens and Finish visit.
 * - `targetMs` and `maxMs` are REPORTED, never enforced: wall clock on shared runners would flake (decision 8).
 * - `owner` is the plan that brings the row to its target; `budget` is the B-n tag of the plan's budget table.
 *
 * Rows that no plan has built yet are listed with `kind: "later"` so the table is complete from the first commit; they are measured when their plan lands.
 */
import ceilings from "./latency-ceilings.json";

export type BudgetKind =
  | "page-in-app" // click on a link, skeleton, first data element (B-1, B-2)
  | "page-full" // page.goto, first data element (B-3)
  | "typeahead" // last keystroke, first option (B-4, B-5)
  | "save" // click or Enter, pending, confirmed (B-6, B-7, B-8)
  | "open" // a sheet's own read when it opens: click, the read's data on screen (V2-10 10-02; no RSC page request, as a save)
  | "live" // a change in another browser, visible here (B-11)
  | "background" // a request the shell makes on its own
  | "request-budget" // the PR lane's per-path ceilings (V2-09d)
  | "reference" // the reference catalogue download (B-14): bytes, blocking
  | "later";

export interface CeilingSource {
  maxCalls: number;
  maxDepth: number;
  /** How much of the two totals above is allowance (a row whose work after the answer runs beside the screen's own reads); the waited ceilings have none. */
  slack?: number;
  /**
   * What the person may wait for: the calls that end before the row's main mark, and their depth. Also blocking. It is what keeps work the server does after
   * its answer out of the wait: `maxCalls` counts both and cannot tell a document made after "Finish visit" from one the doctor waited for.
   */
  maxWaitedCalls?: number;
  maxWaitedDepth?: number;
  /** Why a ceiling rose above its baseline (set by `latency-ceilings.mjs --only <row> --reason`; the PO approves each one). */
  reason?: string;
  /** Where the numbers come from: the baseline summary's entry (`summary.json` path#row id). Never typed. */
  source: string;
}

export interface BudgetRow {
  id: string;
  kind: BudgetKind;
  /** The B-n tag in the plan's budget table. */
  budget: string;
  label: string;
  /** Report-only (ms). */
  targetMs?: number;
  maxMs?: number;
  /** Report-only (ms): the layout skeleton visible after the click (B-2). */
  skeletonTargetMs?: number;
  /** The plan that brings the row to its target. */
  owner: string;
  /** Per-path ceilings of a `request-budget` row (the V2-09d spec): `"GET /auth/v1/user" -> 0`. */
  byPath?: Record<string, number>;
  /** Part of the per-PR `@budget` subset (R-4). */
  pr?: boolean;
  /**
   * `save` rows (09E-08, B-7): the RSC page requests the save may cause (blocking, default 0). The Schedule is a server-rendered screen until 09E-12, so a
   * save made there refreshes its route once; sign and finish reads the sealed record once (`router.refresh`); a start navigates to the consult.
   */
  maxRsc?: number;
  /** `reference` rows (09E-11, B-14): the most bytes the browser may transfer for one catalogue version (blocking). */
  maxBytes?: number;
  /**
   * A page row whose step needs no call by design (09E-12, B-9: the Schedule's view switch draws from the week the device already holds): the tracer's
   * "the navigation waited for at least one call" acceptance does not apply; its ceiling (0 / 0) is the blocking check.
   */
  zeroCalls?: true;
}

const ONE_SECOND = { targetMs: 1_000, maxMs: 1_300, skeletonTargetMs: 150 };
const FULL_LOAD = { targetMs: 1_500, maxMs: 2_000 };
const TYPEAHEAD = { targetMs: 100, maxMs: 150 };
const SAVE_CONFIRMED = { targetMs: 500, maxMs: 700 };
const SAVE_REVERSIBLE = { targetMs: 100, maxMs: 150 };

/** Every measure of the latency lane. The role letter in an id: R receptionist, D doctor, O owner, P the public (signed out). */
export const BUDGET_ROWS: readonly BudgetRow[] = [
  // B-1, B-2: in-app, link click to the first data element
  { id: "in-app.R.today", kind: "page-in-app", budget: "B-1", label: "Receptionist: Today (nav link)", ...ONE_SECOND, owner: "09E-06", pr: true },
  { id: "in-app.R.schedule-day", kind: "page-in-app", budget: "B-1", label: "Receptionist: Schedule, day (nav link)", ...ONE_SECOND, owner: "09E-12", pr: true },
  { id: "in-app.R.schedule-week", kind: "page-in-app", budget: "B-1", label: "Receptionist: Schedule, week (view switch)", ...ONE_SECOND, owner: "09E-12", zeroCalls: true },
  { id: "in-app.R.patients", kind: "page-in-app", budget: "B-1", label: "Receptionist: Patients (nav link)", ...ONE_SECOND, owner: "09E-06", pr: true },
  // V2-11 11-02 (D-3, D-4): the record is one read (public.patient_profile, the view row in the same call); a tab with data of its own is one read more.
  { id: "in-app.R.patient", kind: "page-in-app", budget: "B-1", label: "Receptionist: a patient (row link)", ...ONE_SECOND, owner: "11-02", pr: true },
  { id: "in-app.R.patient-visits", kind: "page-in-app", budget: "B-1", label: "Receptionist: a patient's Visits tab (tab link)", ...ONE_SECOND, owner: "11-02" },
  { id: "in-app.R.visits", kind: "page-in-app", budget: "B-1", label: "Receptionist: Visits (nav link)", ...ONE_SECOND, owner: "09E-06" },
  // V2-11 11-01 (D-1): the registers, one read each (public.patients_page / visits_page / referrals_page); a next page is one read by its keyset cursor.
  { id: "in-app.R.patients-next", kind: "page-in-app", budget: "B-1", label: "Receptionist: Patients, the next page (keyset cursor in the URL)", ...ONE_SECOND, owner: "11-01" },
  { id: "in-app.D.referrals", kind: "page-in-app", budget: "B-1", label: "Doctor: Referrals (nav link)", ...ONE_SECOND, owner: "11-01" },
  { id: "in-app.D.today", kind: "page-in-app", budget: "B-1", label: "Doctor: Today, doctor mode (nav link)", ...ONE_SECOND, owner: "09E-06", pr: true },
  { id: "in-app.D.consult-draft", kind: "page-in-app", budget: "B-1", label: "Doctor: a consult in draft (Open consult)", ...ONE_SECOND, owner: "09E-05", pr: true },
  { id: "in-app.D.consult-sealed", kind: "page-in-app", budget: "B-1", label: "Doctor: a sealed consult (Visits row link)", ...ONE_SECOND, owner: "09E-05" },
  { id: "in-app.D.patient", kind: "page-in-app", budget: "B-1", label: "Doctor: a patient (Patients row link)", ...ONE_SECOND, owner: "09E-06" },
  { id: "in-app.O.settings-clinic", kind: "page-in-app", budget: "B-1", label: "Owner: Settings, clinic (nav link)", ...ONE_SECOND, owner: "09E-06" },
  // V2-11 11-03: the Team page (moved from /staff, D-15) is one read (public.team_page: members, last sign-in, invitations, versions).
  { id: "in-app.O.team", kind: "page-in-app", budget: "B-1", label: "Owner: Settings, team (nav link)", ...ONE_SECOND, owner: "11-03", pr: true },
  { id: "in-app.O.profile-security", kind: "page-in-app", budget: "B-1", label: "Owner: Profile, sign-in and security (link)", ...ONE_SECOND, owner: "11-04" },
  { id: "in-app.O.billing-reports", kind: "page-in-app", budget: "B-1", label: "Owner: Billing reports (nav link; the receptionist has the permission but no link)", ...ONE_SECOND, owner: "09E-06" },
  // V2-10 10-05 (D-13): the collections register, one read (public.billing_collections: rows, totals and versions of one statement).
  { id: "in-app.O.collections", kind: "page-in-app", budget: "B-1", label: "Owner: Collections register (the link on Billing & Reports)", ...ONE_SECOND, owner: "10-05", pr: true },
  { id: "in-app.O.collections-next-page", kind: "page-in-app", budget: "B-1", label: "Owner: Collections register, the next page (keyset cursor in the URL)", ...ONE_SECOND, owner: "10-05" },

  // B-3: full load of the same pages
  { id: "full.R.today", kind: "page-full", budget: "B-3", label: "Receptionist: Today, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.R.schedule-day", kind: "page-full", budget: "B-3", label: "Receptionist: Schedule, day, full load", ...FULL_LOAD, owner: "09E-12" },
  { id: "full.R.schedule-week", kind: "page-full", budget: "B-3", label: "Receptionist: Schedule, week, full load", ...FULL_LOAD, owner: "09E-12" },
  { id: "full.R.patients", kind: "page-full", budget: "B-3", label: "Receptionist: Patients, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.R.patient", kind: "page-full", budget: "B-3", label: "Receptionist: a patient, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.R.patient-visits", kind: "page-full", budget: "B-3", label: "Receptionist: a patient's Visits tab, full load", ...FULL_LOAD, owner: "11-02" },
  { id: "full.R.visits", kind: "page-full", budget: "B-3", label: "Receptionist: Visits, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.R.billing-reports", kind: "page-full", budget: "B-3", label: "Receptionist: Billing reports, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.O.collections", kind: "page-full", budget: "B-3", label: "Owner: Collections register, full load", ...FULL_LOAD, owner: "10-05" },
  { id: "full.D.today", kind: "page-full", budget: "B-3", label: "Doctor: Today, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.D.consult-draft", kind: "page-full", budget: "B-3", label: "Doctor: a consult in draft, full load", ...FULL_LOAD, owner: "09E-05" },
  { id: "full.D.consult-sealed", kind: "page-full", budget: "B-3", label: "Doctor: a sealed consult, full load", ...FULL_LOAD, owner: "09E-05" },
  { id: "full.D.patient", kind: "page-full", budget: "B-3", label: "Doctor: a patient, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.O.settings-clinic", kind: "page-full", budget: "B-3", label: "Owner: Settings, clinic, full load", ...FULL_LOAD, owner: "09E-06" },
  { id: "full.O.team", kind: "page-full", budget: "B-3", label: "Owner: Settings, team, full load", ...FULL_LOAD, owner: "11-03" },
  { id: "full.O.profile-security", kind: "page-full", budget: "B-3", label: "Owner: Profile, sign-in and security, full load", ...FULL_LOAD, owner: "11-04" },
  // V2-11 11-05 (M4.7): a public shared-document link (`/r/<token>`, signed out; P = the public): the token resolution and the object's signing.
  { id: "full.P.share-link", kind: "page-full", budget: "B-3", label: "Public: a shared document link (/r/<token>), full load", ...FULL_LOAD, owner: "11-05" },

  // B-4, B-5: typeahead (the last keystroke to the first option)
  { id: "type.D.medicine", kind: "typeahead", budget: "B-4", label: "Doctor: medicine search (Rx field, on the device, full-size synthetic catalogue)", ...TYPEAHEAD, owner: "09E-11", pr: true },
  { id: "type.D.diagnosis", kind: "typeahead", budget: "B-4", label: "Doctor: diagnosis search (on the device)", ...TYPEAHEAD, owner: "09E-10", pr: true },
  { id: "type.D.substance", kind: "typeahead", budget: "B-4", label: "Doctor: allergy substance search (on the device)", ...TYPEAHEAD, owner: "09E-09", pr: true },
  { id: "type.R.patient-today", kind: "typeahead", budget: "B-5", label: "Receptionist: patient search on Today (walk-in)", targetMs: 700, maxMs: 900, owner: "core-screen-speed", pr: true },
  { id: "type.R.patient-register", kind: "typeahead", budget: "B-5", label: "Receptionist: patient search in the booking sheet", targetMs: 700, maxMs: 900, owner: "measured, not changed" },
  // V2-11 11-01 (D-2): the patient directory's search (200 ms debounce, the URL replaced, one register read on the server).
  { id: "search.R.patients", kind: "typeahead", budget: "B-5", label: "Receptionist: patient search on the Patients register (?q= in the URL)", targetMs: 700, maxMs: 900, owner: "11-01" },

  // B-6, B-7, B-8: saves (click or Enter, the pending state, the server-confirmed state)
  { id: "save.R.check-in", kind: "save", budget: "B-7", label: "Receptionist: check in", ...SAVE_CONFIRMED, owner: "09E-08", pr: true },
  { id: "save.R.register-book", kind: "save", maxRsc: 1, budget: "B-7", label: "Receptionist: register and book", ...SAVE_CONFIRMED, owner: "09E-08" },
  { id: "save.R.book", kind: "save", maxRsc: 1, budget: "B-7", label: "Receptionist: book from Schedule", ...SAVE_CONFIRMED, owner: "09E-08" },
  { id: "save.R.reschedule", kind: "save", maxRsc: 1, budget: "B-7", label: "Receptionist: reschedule", ...SAVE_CONFIRMED, owner: "09E-08" },
  { id: "save.R.cancel", kind: "save", maxRsc: 1, budget: "B-7", label: "Receptionist: cancel", ...SAVE_CONFIRMED, owner: "09E-08" },
  { id: "save.R.collect", kind: "save", budget: "B-7", label: "Receptionist: collect payment", ...SAVE_CONFIRMED, owner: "09E-08" },
  // V2-10 10-03: the invoice line commands from the checkout drawer (one command each, the answer applied with setQueryData, no RSC refresh).
  { id: "save.R.add-item", kind: "save", maxRsc: 0, budget: "B-7", label: "Receptionist: add a charge to an issued bill", ...SAVE_CONFIRMED, owner: "10-03", pr: true },
  { id: "save.R.remove-item", kind: "save", maxRsc: 0, budget: "B-7", label: "Receptionist: remove a charge from an issued bill", ...SAVE_CONFIRMED, owner: "10-03" },
  // V2-10 10-04: the invoice sheet's corrections (one command each, the answer applied with setQueryData, no RSC refresh).
  // V2-11 11-03 (D-6): suspend a member from the Team page (confirm class, the answer applied to the row).
  { id: "save.O.suspend", kind: "save", maxRsc: 0, budget: "B-7", label: "Owner: suspend a member from the Team page", ...SAVE_CONFIRMED, owner: "11-03" },
  { id: "save.O.refund", kind: "save", maxRsc: 0, budget: "B-7", label: "Owner: refund part of a paid bill from the invoice sheet", ...SAVE_CONFIRMED, owner: "10-04", pr: true },
  { id: "save.R.cancel-invoice", kind: "save", maxRsc: 0, budget: "B-7", label: "Receptionist: cancel an unpaid bill from the invoice sheet", ...SAVE_CONFIRMED, owner: "10-04" },
  { id: "save.D.start-consult", kind: "save", maxRsc: 2, budget: "B-7", label: "Doctor: start consult", ...SAVE_CONFIRMED, owner: "09E-08" },
  { id: "save.D.draft-autosave", kind: "save", budget: "B-6", label: "Doctor: draft autosave", ...SAVE_REVERSIBLE, owner: "09E-08" },
  { id: "save.D.add-diagnosis", kind: "save", budget: "B-6", label: "Doctor: add a diagnosis", ...SAVE_REVERSIBLE, owner: "09E-08" },
  { id: "save.D.add-rx-line", kind: "save", budget: "B-6", label: "Doctor: add an Rx line by keyboard", ...SAVE_REVERSIBLE, owner: "09E-08", pr: true },
  { id: "save.D.edit-rx-line", kind: "save", budget: "B-6", label: "Doctor: edit an Rx line", ...SAVE_REVERSIBLE, owner: "09E-08" },
  { id: "save.D.allergies", kind: "save", budget: "B-7", label: "Doctor: record allergies", ...SAVE_CONFIRMED, owner: "09E-08" },
  { id: "save.D.sign-finish", kind: "save", maxRsc: 1, budget: "B-8", label: "Doctor: sign and finish", targetMs: 1_000, maxMs: 1_400, owner: "09E-08" },
  // V2-10 10-02 (D-10): Sign & Bill opens with one context read (the clinic's fee, the visit's version), and signs at the clinic's fee with that version.
  { id: "open.D.sign-and-bill", kind: "open", budget: "B-1", label: "Doctor: open Sign & Bill (its one context read, the clinic's fee on screen)", ...ONE_SECOND, owner: "10-02", pr: true },
  // V2-10 10-05 (P2-10): the receipt sheet's one read (the payload the PDF is drawn from), from a collections register row.
  { id: "open.R.receipt", kind: "open", budget: "B-1", label: "Receptionist: open a receipt from the collections register (its one read, the receipt on screen)", ...ONE_SECOND, owner: "10-05" },
  { id: "save.D.sign-and-bill", kind: "save", maxRsc: 1, budget: "B-8", label: "Doctor: Sign & Bill at the clinic's fee, with the visit version", targetMs: 1_000, maxMs: 1_400, owner: "10-02", pr: true },
  { id: "save.D.sign-and-bill-whatsapp", kind: "save", maxRsc: 1, budget: "B-8", label: "Doctor: Sign & Bill with the WhatsApp message ticked", targetMs: 1_000, maxMs: 1_400, owner: "core-screen-speed", pr: true },

  // B-11: a change made in another browser
  { id: "live.R.check-in-elsewhere", kind: "live", budget: "B-11", label: "Receptionist: a check-in made in a second browser moves the row", targetMs: 2_000, maxMs: 3_000, owner: "09E-04" },

  // B-11, the board's own re-read (09E-03): one `GET /api/today/board` into the board's query, at the current service's calls and depth until 09E-06 lowers it to 1 and 1.
  { id: "live.today.refresh", kind: "live", budget: "B-11", label: "Receptionist: Today's refresh (a signal or a resume) is one board read", owner: "09E-06" },

  // B-14: the CDCI reference download (09E-11): bytes transferred per version block; IndexedDB bytes, the worker's index build at 4x CPU and its heap are
  // reported. "0 calls during use" is the medicine typeahead row above.
  {
    id: "ref.D.cdci-download",
    kind: "reference",
    budget: "B-14",
    label: "Doctor: CDCI reference download, one version (substances + medicines, full-size synthetic catalogue)",
    targetMs: 1_500,
    maxBytes: 1_600_000,
    owner: "09E-11",
  },

  // Background requests the shell makes on its own (held during every measured window, R-4)
  { id: "bg.session-status", kind: "background", budget: "R-4", label: "The shell's session status check (on load, resume, every 5 min)", owner: "09E-13" },

  // The V2-09d request-budget spec's per-path ceilings (PR lane; the spec reads them from here)
  {
    id: "request.in-app.patients",
    kind: "request-budget",
    budget: "09D",
    label: "In-app navigation to Patients: no identity or context call",
    owner: "09E-06",
    byPath: { "GET /auth/v1/user": 0, "POST /rest/v1/rpc/my_tenant_access": 0, "GET /rest/v1/memberships": 0 },
  },
  {
    id: "request.in-app.today",
    kind: "request-budget",
    budget: "09D",
    label: "In-app navigation to Today: the doctor directory is the one memberships read",
    owner: "09E-06",
    byPath: { "GET /auth/v1/user": 0, "POST /rest/v1/rpc/my_tenant_access": 0, "GET /rest/v1/memberships": 1 },
  },
  {
    id: "request.full.today",
    kind: "request-budget",
    budget: "09D",
    label: "Full load of Today: the on-load status check is the only Auth and access-level call",
    owner: "09E-06",
    byPath: { "GET /auth/v1/user": 1, "POST /rest/v1/rpc/my_tenant_access": 1, "GET /rest/v1/memberships": 3 },
  },

  // Owned by later plans; listed so the table is complete (measured when the plan lands)
  { id: "later.schedule-adjacent", kind: "later", budget: "B-9", label: "Schedule: an adjacent day or week, prefetched", targetMs: 100, maxMs: 150, owner: "09E-12" },
  { id: "later.schedule-range", kind: "later", budget: "B-10", label: "Schedule: any other range up to 42 days", targetMs: 600, maxMs: 800, owner: "09E-12" },
  { id: "later.live-dropped-signal", kind: "later", budget: "B-12", label: "A change with the signal dropped, recovered by the heartbeat", targetMs: 65_000, owner: "09E-04" },
  { id: "later.heartbeat", kind: "later", budget: "B-13", label: "Heartbeat while a live screen is visible: 1 call per 60 s on a healthy channel, per 12 s otherwise; 0 while hidden", owner: "09E-04" },
  { id: "later.first-load-js", kind: "later", budget: "B-15", label: "First-load JS of /today and /consultation/[id]", owner: "09E-03" },
];

export function budgetRow(id: string): BudgetRow {
  const row = BUDGET_ROWS.find((r) => r.id === id);
  if (!row) throw new Error(`latency budgets: no row "${id}"`);
  return row;
}

/** The blocking ceilings of a lane row (from the baseline JSON), or null before the baseline has been taken. */
export function ceilingOf(id: string): CeilingSource | null {
  return (ceilings.rows as Record<string, CeilingSource | undefined>)[id] ?? null;
}

/** A `request-budget` row's ceiling for one path (0 when the path is not listed: any call to it is over budget). */
export function pathCeiling(id: string, key: string): number {
  const row = budgetRow(id);
  if (row.kind !== "request-budget" || !row.byPath) throw new Error(`latency budgets: "${id}" is not a request-budget row`);
  return row.byPath[key] ?? 0;
}
