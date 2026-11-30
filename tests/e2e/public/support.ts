/**
 * V2-11 11-05: shared pieces of the public token page specs (`/r/<token>`, `/reports/view?token=`, `/reschedule/<token>`): synthetic clinics
 * with share links in every state, the four widths (320 first), axe and the no-horizontal-scroll check, and the response headers every
 * public page keeps (`no-store`, no `Set-Cookie`). Seeds use the service role; the run's teardown removes the clinics. Tokens are never
 * attached or logged.
 */
import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page, TestInfo } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { expect } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedTenantSubscription, seedTenantWithOwner } from "../../helpers/tenants";
import { testTag } from "../support/m0-data";
import { uniqueSyntheticIp } from "../../helpers/rate-limit";

/**
 * V2-11 11-07 (CI 46326048421): the public token routes are limited per client address (12A `public.token_ip`, 30 a minute). The local e2e
 * server is not behind the platform, so it takes `x-forwarded-for` as sent: each test, and each visit of a state loop, comes from its own
 * synthetic documentation address (2001:db8::/32), as `security/public-token-rate-limit.spec.ts` does; that spec keeps the 429 case. In
 * production the address is the platform's (Vercel overwrites a client-sent X-Forwarded-For; lib/rate-limit/limit.ts `clientIp`).
 */
export const PER_TEST_ADDRESS = {
  extraHTTPHeaders: async ({}, provide: (headers: Record<string, string>) => Promise<void>) => {
    await provide({ "x-forwarded-for": uniqueSyntheticIp() });
  },
} as const;

/** A new synthetic client address for the page's next visit (a state loop's 30+ visits stay under the per-address limit). */
export async function asNewVisitor(page: Page): Promise<void> {
  await page.setExtraHTTPHeaders({ "x-forwarded-for": uniqueSyntheticIp() });
}

export const PUBLIC_WIDTHS = [
  { width: 320, height: 640 },
  { width: 360, height: 780 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
] as const;

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/** A 1x1 PNG (synthetic image bytes for a shared document's preview). */
const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

export const sha256 = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
export const newToken = () => randomBytes(32).toString("hex");

export interface ShareClinic {
  tenantId: string;
  ownerId: string;
  name: string;
  phone: string;
  address: string;
  patientName: string;
  doctorName: string;
  registration: string;
  /** The image document's title and tokens by state. */
  docTitle: string;
  tokens: { ok: string; revoked: string; expired: string; prescription: string };
}

/**
 * A clinic (full access unless `expired`) with one patient, one uploaded image document and one prescription (not archived), and the links:
 * the document (live, revoked, expired) and the prescription (live). `expired`: the clinic's subscription ended 30 days ago (SUB-D6).
 */
export async function seedShareClinic(label: string, opts: { expired?: boolean } = {}): Promise<ShareClinic> {
  const admin = getAdminClient();
  const tag = testTag();
  const name = `E2E Synthetic ${label} Clinic ${tag}`;
  const owner = await seedTenantWithOwner(name);
  const phone = `+91900007${String(Math.floor(Math.random() * 10_000)).padStart(4, "0")}`;
  const address = `${tag} Synthetic Road, Test Town`;
  const doctorName = `Dr Synthetic ${label} ${tag}`;
  const registration = `SYN-REG-${tag.toUpperCase()}`;
  await admin.from("tenants").update({ phone, address }).eq("id", owner.tenantId).throwOnError();
  await admin
    .from("memberships")
    .update({ full_name: doctorName, medical_council_reg_no: registration })
    .eq("tenant_id", owner.tenantId)
    .eq("user_id", owner.userId)
    .throwOnError();

  const patientName = `E2E Synthetic ${label} Patient ${tag}`;
  const { data: patient } = await admin
    .from("patients")
    .insert({ tenant_id: owner.tenantId, full_name: patientName, phone: "+919000071101", sex: "other", age: 40, allergies: [], created_by: owner.userId })
    .select("id")
    .single()
    .throwOnError();
  const patientId = patient!.id as string;

  const docId = crypto.randomUUID();
  const storagePath = `tenants/${owner.tenantId}/patients/${patientId}/labs/${docId}.png`;
  const { error: upErr } = await admin.storage.from("clinic-records").upload(storagePath, PNG_1X1, { contentType: "image/png", upsert: true });
  if (upErr) throw new Error(`seed upload failed: ${upErr.message}`);
  const docTitle = `Synthetic Scan ${tag}`;
  await admin
    .from("patient_documents")
    .insert({
      id: docId,
      tenant_id: owner.tenantId,
      patient_id: patientId,
      title: docTitle,
      original_filename: `scan-${tag}.png`,
      storage_path: storagePath,
      file_size_bytes: PNG_1X1.length,
      mime_type: "image/png",
      report_date: new Date().toISOString().slice(0, 10),
      uploaded_by: owner.userId,
    })
    .throwOnError();

  const { data: visit } = await admin
    .from("visits")
    .insert({ tenant_id: owner.tenantId, patient_id: patientId, doctor_id: owner.userId, origin_type: "walk_in", created_by: owner.userId })
    .select("id")
    .single()
    .throwOnError();
  const { data: rx } = await admin
    .from("prescriptions")
    .insert({ tenant_id: owner.tenantId, visit_id: visit!.id, patient_id: patientId, doctor_id: owner.userId })
    .select("id")
    .single()
    .throwOnError();

  const tokens = { ok: newToken(), revoked: newToken(), expired: newToken(), prescription: newToken() };
  const docLink = (token: string, extra: Record<string, unknown> = {}) => ({
    tenant_id: owner.tenantId,
    document_id: docId,
    resource_type: "patient_document",
    resource_id: docId,
    token_hash: sha256(token),
    created_by: owner.userId,
    ...extra,
  });
  // One insert per link: a multi-row insert sends NULL for a column another row names (expires_at has a default only when omitted).
  for (const row of [
    docLink(tokens.ok),
    docLink(tokens.revoked, { revoked_at: new Date().toISOString() }),
    docLink(tokens.expired, { expires_at: new Date(Date.now() - 60_000).toISOString(), created_at: new Date(Date.now() - 8 * 86_400_000).toISOString() }),
    { tenant_id: owner.tenantId, resource_type: "prescription", resource_id: rx!.id, token_hash: sha256(tokens.prescription), created_by: owner.userId },
  ]) {
    await admin.from("document_share_tokens").insert(row as never).throwOnError();
  }

  if (opts.expired) await seedTenantSubscription(owner.tenantId, { status: "expired" });
  return { tenantId: owner.tenantId, ownerId: owner.userId, name, phone, address, patientName, doctorName, registration, docTitle, tokens };
}

/** axe 0 serious/critical on the whole page and no horizontal scroll at this width. */
export async function expectPublicPageClean(page: Page, testInfo: TestInfo, label: string): Promise<void> {
  const width = page.viewportSize()?.width ?? 0;
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const blocking = result.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
  if (blocking.length) {
    await testInfo.attach(`axe-${label}-${width}.json`, { body: JSON.stringify(result.violations, null, 2), contentType: "application/json" });
  }
  expect(blocking, `axe ${label} at ${width}px`).toEqual([]);
  const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(scrolls, `horizontal scroll ${label} at ${width}px`).toBe(false);
}

/** The widths a state is checked at: all four on desktop Chromium, the device's own on the phone projects. */
export function widthsFor(projectName: string): ReadonlyArray<{ width: number; height: number } | null> {
  return projectName === "desktop-chrome" ? PUBLIC_WIDTHS : [null];
}

/** A signed-out GET of a public page: 200, `no-store`, and no cookie set. */
export async function expectPublicHeaders(request: APIRequestContext, path: string): Promise<void> {
  const res = await request.get(path, { maxRedirects: 0 });
  expect(res.status(), path.replace(/[0-9a-f]{64}/g, "<token>")).toBe(200);
  const headers = res.headers();
  expect(headers["cache-control"] ?? "", "no-store").toContain("no-store");
  expect(headers["set-cookie"], "no Set-Cookie on a public page").toBeUndefined();
}
