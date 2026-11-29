/**
 * V2-09e 09E-01: the page rows of the latency lane (B-1 in-app, B-3 full load): which page, which role, which link is clicked, and which
 * element is "the first data" of the page. Selectors only; the measuring is `latency-run.ts`, the assertions are the budgets.
 *
 * First data element of a page: a thing only the page's own data makes (a lane, the first patient row, the Rx entry row, the first grid slot),
 * never the layout or the skeleton.
 */
import type { Locator, Page } from "@playwright/test";
import type { MarkSpec } from "../support/latency";
import type { E2eRole } from "../support/run-data";
import { run, seedPatient, seedSignedConsultation, seedVisit, testTag } from "../support/m0-data";
import { getAdminClient } from "../../helpers/supabase-admin";
import { todayInTz } from "@/lib/datetime";

/** What a row needs to know about this run: the seeded ids and names. */
export interface PageContext {
  patientId: string;
  patientName: string;
  /** The run's visit, in consultation with the run's doctor (a consult in draft). */
  visitId: string;
  /** A sealed consultation of the run's doctor (seeded only for the rows that open one). */
  sealed?: { visitId: string; patientName: string; medicine: string };
}

export async function pageContext(def: { sealed?: boolean; collections?: boolean; patients?: boolean }): Promise<PageContext> {
  const { tenantA } = run();
  const base = { patientId: tenantA.patientId, patientName: tenantA.patientName, visitId: tenantA.visitId };
  if (def.collections) await seedCollectionsToday();
  if (def.patients) await seedDirectoryPage();
  if (!def.sealed) return base;
  const sealed = await seedSignedConsultation("Perf sealed");
  return { ...base, sealed: { visitId: sealed.visitId, patientName: sealed.patientName, medicine: sealed.medicine } };
}

export interface PageRowDef {
  /** The id of the in-app row (`in-app.R.patients`); the full-load row is `full.` plus the rest. */
  id: string;
  role: E2eRole;
  /** The page the step starts from and the page it ends on (a pathname plus query). */
  from: (ctx: PageContext) => string;
  to: (ctx: PageContext) => string;
  /** What the user clicks on `from` (a real `next/link` or the view switch). */
  click: (page: Page, ctx: PageContext) => Locator;
  /** The first data element of the destination. */
  data: (ctx: PageContext) => MarkSpec;
  /** The row opens a sealed consultation: seed one first. */
  sealed?: boolean;
  /** V2-10 10-05: the row pages the collections register: seed more than one page (51 payments) of today first. */
  collections?: boolean;
  /** V2-11 11-01: the row pages the patient directory: seed more than one page (51 patients) first. */
  patients?: boolean;
}

/** V2-11 11-01: 51 patients of tenant A (once per run: a fixed name marks the set), so the patient directory has a second page whatever else the run made. */
async function seedDirectoryPage(): Promise<void> {
  const { tenantA } = run();
  const admin = getAdminClient();
  const marker = "E2E Synthetic PerfDirectory 00";
  const existing = await admin.from("patients").select("id").eq("tenant_id", tenantA.id).eq("full_name", marker).maybeSingle();
  if (existing.data) return;
  await admin
    .from("patients")
    .insert(
      Array.from({ length: 51 }, (_, i) => ({
        tenant_id: tenantA.id,
        full_name: `E2E Synthetic PerfDirectory ${String(i).padStart(2, "0")}`,
        phone: `+919000${String(80_000 + i).padStart(6, "0")}`,
        allergies: [],
        created_by: tenantA.users.owner.id,
      })),
    )
    .throwOnError();
}

/**
 * V2-10 10-05: 51 payments of ₹1 today (00:01 IST) on one bill of tenant A, so the register has a second page. Seeded once per run (the bill's number is
 * fixed): the register's own reads are what is measured, not these rows.
 */
async function seedCollectionsToday(): Promise<void> {
  const { tenantA } = run();
  const admin = getAdminClient();
  const number = "E2E-PERF-COLLECTIONS";
  const existing = await admin.from("invoices").select("id").eq("tenant_id", tenantA.id).eq("invoice_number", number).maybeSingle();
  if (existing.data) return;
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic PerfCollections ${testTag()}`);
  const visitId = await seedVisit({ tenantId: tenantA.id, patientId: patient.id, doctorId: tenantA.users.doctor.id, createdBy: tenantA.users.receptionist.id, status: "completed" });
  const { data: invoice } = await admin
    .from("invoices")
    .insert({ tenant_id: tenantA.id, visit_id: visitId, patient_id: patient.id, invoice_number: number, subtotal: 1000, total_amount: 1000, status: "issued" })
    .select("id")
    .single()
    .throwOnError();
  const today = todayInTz("Asia/Kolkata");
  const at = Date.parse(`${today}T00:01:00+05:30`);
  await admin
    .from("payments")
    .insert(Array.from({ length: 51 }, (_, i) => ({ tenant_id: tenantA.id, invoice_id: invoice!.id, amount: 1, payment_method: "cash", recorded_by: tenantA.users.receptionist.id, recorded_at: new Date(at + i * 1000).toISOString() })))
    .throwOnError();
}

const nav = (name: string) => (page: Page) => page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name, exact: true });
const inMain = (href: string) => (page: Page) => page.locator(`#main a[href="${href}"]`).first();

const TODAY_LANE: MarkSpec = { selector: "[data-today-board] [data-lane]" };
const TABLE_ROW: MarkSpec = { selector: "#main table tbody tr" };

export const PAGE_ROWS: readonly PageRowDef[] = [
  { id: "in-app.R.today", role: "receptionist", from: () => "/patients", to: () => "/today", click: nav("Today"), data: () => TODAY_LANE },
  {
    id: "in-app.R.schedule-day",
    role: "receptionist",
    from: () => "/today",
    to: () => "/schedule",
    click: nav("Schedule"),
    data: () => ({ selector: "#main [data-day-grid]" }),
  },
  {
    id: "in-app.R.schedule-week",
    role: "receptionist",
    from: () => "/schedule",
    to: () => "/schedule?view=week",
    click: (page) => page.getByRole("radio", { name: "Week" }),
    // V2-09f: the week view is the time grid from 768 px and the overview list below; both sit in `[data-week-view]`.
    data: () => ({ selector: "#main [data-week-view]" }),
  },
  {
    id: "in-app.R.patients",
    role: "receptionist",
    from: () => "/today",
    to: () => "/patients",
    click: nav("Patients"),
    data: () => TABLE_ROW,
  },
  {
    id: "in-app.R.patient",
    role: "receptionist",
    // V2-11 11-01: the directory is paginated; the run's patient is found by name (the search in the URL), not assumed on page 1.
    from: (ctx) => `/patients?q=${encodeURIComponent(ctx.patientName)}`,
    to: (ctx) => `/patients/${ctx.patientId}`,
    click: (page, ctx) => inMain(`/patients/${ctx.patientId}`)(page),
    data: (ctx) => ({ selector: "#main h1", text: ctx.patientName }),
  },
  {
    // V2-11 11-02 (D-4): the record's Visits tab (a sub-route under the record's layout); the first data is the first visit of the history page.
    id: "in-app.R.patient-visits",
    role: "receptionist",
    from: (ctx) => `/patients/${ctx.patientId}`,
    to: (ctx) => `/patients/${ctx.patientId}/visits`,
    click: (page) => page.getByRole("navigation", { name: "Patient record" }).getByRole("link", { name: /^Visits/ }),
    data: () => ({ selector: "#main [data-history-visit]" }),
  },
  { id: "in-app.R.visits", role: "receptionist", from: () => "/today", to: () => "/visits", click: nav("Visits"), data: () => TABLE_ROW },
  {
    // V2-11 11-01: Next on the patient directory (a link: the keyset cursor and the page number in the URL); the first data is the second page's range.
    id: "in-app.R.patients-next",
    role: "receptionist",
    from: () => "/patients",
    to: () => "/patients",
    click: (page) => page.getByRole("navigation", { name: "Patient pages" }).getByRole("link", { name: "Next" }),
    data: () => ({ selector: '#main nav[aria-label="Patient pages"] p', text: "Showing 51" }),
    patients: true,
  },
  {
    // V2-11 11-01: the referrals register from the nav; the first data is the direction tabs' counts (present with or without rows).
    id: "in-app.D.referrals",
    role: "doctor",
    from: () => "/today",
    to: () => "/referrals",
    click: nav("Referrals"),
    data: () => ({ selector: '#main nav[aria-label="Referral direction"]', text: "Sent (" }),
  },
  {
    id: "in-app.D.today",
    role: "doctor",
    from: () => "/patients",
    to: () => "/today",
    click: nav("Today"),
    data: () => TODAY_LANE,
  },
  {
    id: "in-app.D.consult-draft",
    role: "doctor",
    from: () => "/today",
    to: (ctx) => `/consultation/${ctx.visitId}`,
    click: (page, ctx) => page.locator(`[data-today-board] a[href="/consultation/${ctx.visitId}"]`).first(),
    data: () => ({ selector: "[data-rx-search]" }),
  },
  {
    id: "in-app.D.consult-sealed",
    role: "doctor",
    from: () => "/visits",
    to: (ctx) => `/consultation/${ctx.sealed!.visitId}`,
    click: (page, ctx) => inMain(`/consultation/${ctx.sealed!.visitId}`)(page),
    data: (ctx) => ({ selector: "#main", text: ctx.sealed!.medicine }),
    sealed: true,
  },
  {
    id: "in-app.D.patient",
    role: "doctor",
    // V2-11 11-01: the directory is paginated; the run's patient is found by name (the search in the URL), not assumed on page 1.
    from: (ctx) => `/patients?q=${encodeURIComponent(ctx.patientName)}`,
    to: (ctx) => `/patients/${ctx.patientId}`,
    click: (page, ctx) => inMain(`/patients/${ctx.patientId}`)(page),
    data: (ctx) => ({ selector: "#main h1", text: ctx.patientName }),
  },
  {
    id: "in-app.O.settings-clinic",
    role: "owner",
    from: () => "/today",
    to: () => "/settings/clinic",
    click: nav("Clinic"),
    data: () => ({ selector: "[data-rx-print-settings]" }),
  },
  {
    id: "in-app.O.team",
    role: "owner",
    from: () => "/today",
    to: () => "/settings/team",
    click: nav("Team"),
    data: () => ({ selector: "[data-member-row]" }),
  },
  {
    // V2-11 11-04: Profile > Security from its link on My Profile; the first data is the last sign-in (my_account_security).
    id: "in-app.O.profile-security",
    role: "owner",
    from: () => "/profile",
    to: () => "/profile/security",
    click: inMain("/profile/security"),
    data: () => ({ selector: "[data-last-sign-in]" }),
  },
  {
    id: "in-app.O.billing-reports",
    role: "owner",
    from: () => "/today",
    to: () => "/billing/reports",
    click: nav("Billing & Reports"),
    data: () => TABLE_ROW,
  },
  {
    // V2-10 10-05: the register opened from its link on Billing & Reports; the first data is the totals of the filter (present with or without rows).
    id: "in-app.O.collections",
    role: "owner",
    from: () => "/billing/reports",
    to: () => "/billing/collections",
    click: inMain("/billing/collections"),
    data: () => ({ selector: '#main [data-collections-total="net"]' }),
  },
  {
    // V2-10 10-05: Next on the register (a link: the keyset cursor and the page number in the URL); the first data is the second page's range.
    id: "in-app.O.collections-next-page",
    role: "owner",
    from: () => "/billing/collections",
    to: () => "/billing/collections",
    click: (page) => page.getByRole("navigation", { name: "Collections pages" }).getByRole("link", { name: "Next" }),
    data: () => ({ selector: '#main nav[aria-label="Collections pages"] p', text: "Showing 51" }),
    collections: true,
  },
];

export function fullLoadId(id: string): string {
  return id.replace(/^in-app\./, "full.");
}

/**
 * The full-load twin of an in-app row: the same page, opened by an address, with the same first data element. The in-app Billing reports row is the
 * owner's (the receptionist has the permission but no nav link); its full-load row is the receptionist's, as the plan lists it.
 */
export const FULL_ROWS: readonly PageRowDef[] = [
  // The next-page row is a step inside the register (no full-load twin: a full load of the register is full.O.collections).
  ...PAGE_ROWS.filter((r) => r.id !== "in-app.O.billing-reports" && r.id !== "in-app.O.collections-next-page" && r.id !== "in-app.R.patients-next" && r.id !== "in-app.D.referrals").map((r) => ({ ...r, id: fullLoadId(r.id) })),
  { ...PAGE_ROWS.find((r) => r.id === "in-app.O.billing-reports")!, id: "full.R.billing-reports", role: "receptionist" as const },
];
