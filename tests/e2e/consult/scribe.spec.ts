/**
 * V2-12B 12B-03 (AI-05, C37; AI_STRATEGY §4.4 Rule H1/H2, §5.3, §8 AI-P2; 12B-PLAN D-8) and 12B-02 (visibility, PO-21/PO-25): the AI Scribe on the
 * consult, against the loopback Vertex stub (tests/e2e/support/vertex-stub-server.ts). The platform switch and clinic A's opt-in are set for the
 * file and restored after it.
 *   - @golden draft -> the notes are unchanged until a click -> edit examination -> Accept all -> saved: the draft row's provenance marks examination
 *     `edited` and complaints/advice `as_is`, the call is `edited`, one `ai.draft.accepted` audit row; the Preview chip and note are on screen and no
 *     price, meter, Buy or Upgrade text is;
 *   - the nurse has no entry point; an objected patient has none;
 *   - offline (Playwright `setOffline`): the offline message, nothing sent, the notes unchanged;
 *   - Vertex 503: "unavailable", the notes unchanged;
 *   - not opted in: the doctor is told to ask the owner;
 *   - after the trial (Standard, PO-25 default): no entry point and the AI settings page says AI is not available;
 *   - the owner opts in and out on /settings/ai (terms version stored), axe clean at 360, 820 and 1280.
 * Synthetic data only.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { run, seedPatient, seedVisit, testTag } from "../support/m0-data";
import { runPassword, storageStatePath } from "../support/run-data";
import { completePasswordReauth, staleDevice } from "../support/reauth";
import { getAdminClient } from "../../helpers/supabase-admin";
import { seedTenantSubscription } from "../../helpers/tenants";
import { E2E_VERTEX_STUB_URL } from "../../setup/test-env";

test.describe.configure({ mode: "serial" });

const admin = getAdminClient();
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const SHORTHAND = "c/o fever 3d, cough 2d; o/e throat congested; adv steam inhalation BD";
let originalAiFeatures: Record<string, unknown> | null = null;

async function setOptIn(enabled: boolean) {
  const { tenantA } = run();
  const row = enabled
    ? { tenant_id: tenantA.id, enabled: true, accepted_terms_version: "ai-terms-v1", accepted_by: tenantA.users.owner.id, accepted_at: new Date().toISOString() }
    : { tenant_id: tenantA.id, enabled: false };
  const { error } = await admin.from("tenant_ai_settings").upsert(row as never, { onConflict: "tenant_id" });
  if (error) throw new Error(error.message);
}

async function setScribeSwitch(on: boolean) {
  const { error } = await admin
    .from("platform_settings")
    .update({ ai_features: { ...(originalAiFeatures ?? {}), "ai.scribe": on } as never })
    .eq("id", true);
  if (error) throw new Error(error.message);
}

async function stubRequests(): Promise<number> {
  return ((await (await fetch(`${E2E_VERTEX_STUB_URL}/__requests`)).json()) as { count: number }).count;
}
async function resetStub() {
  await fetch(`${E2E_VERTEX_STUB_URL}/__requests`, { method: "DELETE" });
}

async function newConsult(page: Page, opts: { objected?: boolean } = {}) {
  const { tenantA } = run();
  // Digits only after the fixed words (CI 46579330352, 46613667028): the gateway pseudonymises the patient's name tokens in the notes, and a
  // random hex tag such as "0e2bdd" gave the token "bdd", whose transliteration pattern matches the "BD" of the shorthand; the stub then
  // never saw "BD" and the advice came back unexpanded. A letter-free tag yields no name token.
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic Scribe ${parseInt(testTag(), 16)}`);
  if (opts.objected) {
    const { error } = await admin.from("patients").update({ ai_processing_objected: true }).eq("id", patient.id);
    if (error) throw new Error(error.message);
  }
  const visitId = await seedVisit({ tenantId: tenantA.id, patientId: patient.id, doctorId: tenantA.users.doctor.id, createdBy: tenantA.users.receptionist.id, status: "in_consultation" });
  await page.goto(`/consultation/${visitId}`);
  await expect(page.getByLabel("History of Present Illness & Clinical Notes")).toBeVisible();
  await awaitHydrated(page);
  return visitId;
}

async function notesOf(visitId: string) {
  const { data, error } = await admin.from("clinical_notes").select("chief_complaints, clinical_notes, advice, ai_provenance").eq("visit_id", visitId).single();
  if (error) throw new Error(error.message);
  return data as { chief_complaints: unknown[]; clinical_notes: string | null; advice: string[]; ai_provenance: Record<string, Record<string, string>> | null };
}

async function draft(page: Page, shorthand = SHORTHAND) {
  await page.getByRole("button", { name: "AI draft" }).click();
  const panel = page.getByTestId("scribe-panel");
  await panel.getByLabel("Shorthand notes").fill(shorthand);
  await panel.getByRole("button", { name: "Draft", exact: true }).click();
  return panel;
}

test.beforeAll(async () => {
  const current = await admin.from("platform_settings").select("ai_features").eq("id", true).single();
  if (current.error) throw new Error(current.error.message);
  originalAiFeatures = current.data.ai_features as Record<string, unknown>;
  await setScribeSwitch(true);
  await setOptIn(true);
});

test.afterAll(async () => {
  if (originalAiFeatures) await admin.from("platform_settings").update({ ai_features: originalAiFeatures as never }).eq("id", true);
  await setOptIn(false);
  await seedTenantSubscription(run().tenantA.id, { status: "trialing" });
});

test.describe("as the doctor", () => {
  test.use({ storageState: storageStatePath("doctor") });

  test("@golden draft, edit examination, accept all: the record carries the provenance, nothing before the click", async ({ page }) => {
    const visitId = await newConsult(page);
    const panel = await draft(page);
    await expect(panel.getByTestId("scribe-draft")).toBeVisible();
    await expect(panel.getByText("AI draft — review before saving")).toBeVisible();
    await expect(panel.getByText("Preview", { exact: true }).first()).toBeVisible();
    await expect(panel.getByText("AI features are in preview and not yet offered as a paid product.")).toBeVisible();
    // PO-21: no price, meter or upsell on the AI surface.
    await expect(panel).not.toContainText(/₹|\bRs\b|INR|per month|\/month|Buy|Upgrade|Subscribe|drafts left|remaining/i);

    // Rule H1: the draft is on screen, the record is untouched.
    const before = await notesOf(visitId);
    expect(before.chief_complaints).toEqual([]);
    expect(before.ai_provenance).toBeNull();
    await page.waitForTimeout(1_500);
    expect((await notesOf(visitId)).chief_complaints).toEqual([]);

    await panel.getByLabel("Examination item 1").fill("Throat congested, tonsils not enlarged");
    await panel.getByRole("button", { name: "Accept all" }).click();
    await expect(panel.getByTestId("scribe-draft")).toBeHidden();

    await expect.poll(async () => (await notesOf(visitId)).ai_provenance, { timeout: 15_000 }).not.toBeNull();
    const after = await notesOf(visitId);
    const [callId, sections] = Object.entries(after.ai_provenance!)[0];
    expect(sections).toEqual({ complaints: "as_is", examination: "edited", advice: "as_is" });
    expect((after.chief_complaints as Array<{ symptom: string }>).map((c) => c.symptom)).toEqual(["Fever 3d", "Cough 2d"]);
    expect(after.clinical_notes).toContain("O/E: Throat congested, tonsils not enlarged");
    expect(after.advice).toEqual(["Steam inhalation twice daily"]);
    const call = await admin.from("ai_calls").select("accepted, visit_id").eq("id", callId).single();
    expect(call.data).toEqual({ accepted: "edited", visit_id: visitId });
    const audit = await admin.from("audit_logs").select("metadata").eq("action", "ai.draft.accepted").eq("entity_id", visitId);
    expect(audit.data).toHaveLength(1);
  });

  test("an objected patient has no entry point", async ({ page }) => {
    await newConsult(page, { objected: true });
    await expect(page.getByRole("button", { name: "AI draft" })).toHaveCount(0);
  });

  test("offline: the offline message, nothing sent, the notes unchanged", async ({ page, context }) => {
    const visitId = await newConsult(page);
    await resetStub();
    await page.getByRole("button", { name: "AI draft" }).click();
    const panel = page.getByTestId("scribe-panel");
    await panel.getByLabel("Shorthand notes").fill(SHORTHAND);
    await context.setOffline(true);
    try {
      await panel.getByRole("button", { name: "Draft", exact: true }).click();
      await expect(panel.getByTestId("scribe-failure")).toHaveText("You are offline. AI drafting needs a connection. Your notes are unchanged.");
    } finally {
      await context.setOffline(false);
    }
    expect(await stubRequests()).toBe(0);
    expect((await notesOf(visitId)).chief_complaints).toEqual([]);
  });

  test("Vertex 503: unavailable, the notes unchanged", async ({ page }) => {
    const visitId = await newConsult(page);
    const panel = await draft(page, `${SHORTHAND}; stub-503`);
    await expect(panel.getByTestId("scribe-failure")).toHaveText("AI drafting is unavailable right now. Your notes are unchanged.");
    expect((await notesOf(visitId)).chief_complaints).toEqual([]);
  });

  test("not opted in: the doctor is told to ask the clinic owner", async ({ page }) => {
    await setOptIn(false);
    try {
      await newConsult(page);
      await page.getByRole("button", { name: "AI draft" }).click();
      await expect(page.getByTestId("scribe-panel")).toContainText("AI drafting is off for this clinic. Ask the clinic owner to turn it on.");
      await expect(page.getByTestId("scribe-panel").getByLabel("Shorthand notes")).toHaveCount(0);
    } finally {
      await setOptIn(true);
    }
  });
});

test.describe("as the nurse", () => {
  test.use({ storageState: storageStatePath("nurse") });

  test("the nurse has no entry point", async ({ page }) => {
    await newConsult(page);
    await expect(page.getByRole("button", { name: "AI draft" })).toHaveCount(0);
  });
});

test.describe("as the owner", () => {
  test.use({ storageState: storageStatePath("owner") });

  // V2-11 11-07 (D-11): the opt-in is a recent-auth action. The owner works on a device of their own whose password proof is 11 minutes old
  // (support/reauth.ts; the shared storage state stays untouched), so the first change opens the re-auth dialog every run: the spec proves it.
  test("opt out and in on /settings/ai (after the re-auth dialog); the terms version is stored; axe clean at 360, 820 and 1280", async ({ browser }) => {
    test.setTimeout(120_000);
    const { tenantA } = run();
    const device = await staleDevice(browser, { email: tenantA.users.owner.email, password: runPassword() });
    const page = device.page;
    try {
      await optOutAndIn(page, tenantA);
    } finally {
      await setOptIn(true);
      await device.context.close();
    }
  });

  async function optOutAndIn(page: Page, tenantA: ReturnType<typeof run>["tenantA"]): Promise<void> {
    await page.goto("/settings/ai");
    await expect(page.getByTestId("ai-status")).toContainText("AI drafting is on for this clinic.");
    await expect(page.getByText("AI features are in preview and not yet offered as a paid product.", { exact: true })).toBeVisible();
    await expect(page.getByTestId("ai-settings")).not.toContainText(/₹|\bRs\b|INR|per month|\/month|Buy|Upgrade|Subscribe/i);
    await page.getByRole("button", { name: "Turn off" }).click();
    await completePasswordReauth(page, runPassword());
    await expect(page.getByTestId("ai-status")).toContainText("AI drafting is off for this clinic.");
    await page.getByRole("button", { name: "I accept and turn on" }).click();
    await expect(page.getByTestId("ai-status")).toContainText("AI drafting is on for this clinic.");
    const row = await admin.from("tenant_ai_settings").select("enabled, accepted_terms_version, accepted_by").eq("tenant_id", tenantA.id).single();
    expect(row.data).toEqual({ enabled: true, accepted_terms_version: "ai-terms-v1", accepted_by: tenantA.users.owner.id });

    for (const width of [360, 820, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const results = await new AxeBuilder({ page }).include("[data-testid=ai-settings]").withTags(TAGS).analyze();
      expect(results.violations.map((v) => v.id), `axe at ${width}`).toEqual([]);
      const scroll = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(scroll, `no horizontal scroll at ${width}`).toBeLessThanOrEqual(0);
    }
  }

  test("the consult's scribe panel is axe clean at 360, 820 and 1280", async ({ page }) => {
    await newConsult(page);
    await page.getByRole("button", { name: "AI draft" }).click();
    for (const width of [360, 820, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const results = await new AxeBuilder({ page }).include("[data-testid=scribe-panel]").withTags(TAGS).analyze();
      expect(results.violations.map((v) => v.id), `axe at ${width}`).toEqual([]);
    }
  });

  test("after the trial (Standard, PO-25 default): no entry point, and the AI settings page says AI is not available", async ({ page }) => {
    const { tenantA } = run();
    await seedTenantSubscription(tenantA.id, { status: "active" });
    try {
      await newConsult(page);
      await expect(page.getByRole("button", { name: "AI draft" })).toHaveCount(0);
      await page.goto("/settings/ai");
      await expect(page.getByTestId("ai-settings-unavailable")).toContainText("AI drafting is not available for this clinic.");
      await expect(page.getByRole("button", { name: "I accept and turn on" })).toHaveCount(0);
    } finally {
      await seedTenantSubscription(tenantA.id, { status: "trialing" });
    }
  });
});
