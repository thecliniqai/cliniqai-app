/**
 * V2-12B 12B-04 (AI_STRATEGY §8 AI-P4 drills; runbook docs/ops/ai-runbook.md): the kill-switch and outage drills, on desktop-chrome, against the
 * loopback Vertex stub.
 *   - the platform switch flipped off mid-session: the next draft shows the "switched off" message and the stub receives no request;
 *   - Vertex hanging (stub-hang): the gateway aborts at its timeout, "unavailable", the notes untouched, the quota released (no live reservation);
 *   - Vertex answering garbage: "could not draft", the notes untouched.
 * Synthetic data only; the switch and the opt-in are restored after the file.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { run, seedPatient, seedVisit, testTag } from "../support/m0-data";
import { storageStatePath } from "../support/run-data";
import { getAdminClient } from "../../helpers/supabase-admin";
import { E2E_VERTEX_STUB_URL } from "../../setup/test-env";

test.describe.configure({ mode: "serial" });
test.use({ storageState: storageStatePath("doctor") });

const admin = getAdminClient();
let originalAiFeatures: Record<string, unknown> | null = null;

async function setScribeSwitch(on: boolean) {
  const { error } = await admin.from("platform_settings").update({ ai_features: { ...(originalAiFeatures ?? {}), "ai.scribe": on } as never }).eq("id", true);
  if (error) throw new Error(error.message);
}

async function newConsult(page: Page) {
  const { tenantA } = run();
  const patient = await seedPatient(tenantA.id, tenantA.users.owner.id, `E2E Synthetic Scribe Drill ${testTag()}`);
  const visitId = await seedVisit({ tenantId: tenantA.id, patientId: patient.id, doctorId: tenantA.users.doctor.id, createdBy: tenantA.users.receptionist.id, status: "in_consultation" });
  await page.goto(`/consultation/${visitId}`);
  await expect(page.getByLabel("History of Present Illness & Clinical Notes")).toBeVisible();
  await awaitHydrated(page);
  await page.getByRole("button", { name: "AI draft" }).click();
  return { visitId, panel: page.getByTestId("scribe-panel") };
}

async function complaintsOf(visitId: string) {
  const { data, error } = await admin.from("clinical_notes").select("chief_complaints").eq("visit_id", visitId).single();
  if (error) throw new Error(error.message);
  return data.chief_complaints;
}

test.beforeEach(async ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "drills run on desktop-chrome only (12B-04)");
});

test.beforeAll(async () => {
  const { tenantA } = run();
  const current = await admin.from("platform_settings").select("ai_features").eq("id", true).single();
  if (current.error) throw new Error(current.error.message);
  originalAiFeatures = current.data.ai_features as Record<string, unknown>;
  await setScribeSwitch(true);
  const { error } = await admin.from("tenant_ai_settings").upsert(
    { tenant_id: tenantA.id, enabled: true, accepted_terms_version: "ai-terms-v1", accepted_by: tenantA.users.owner.id, accepted_at: new Date().toISOString() } as never,
    { onConflict: "tenant_id" },
  );
  if (error) throw new Error(error.message);
});

test.afterAll(async () => {
  if (originalAiFeatures) await admin.from("platform_settings").update({ ai_features: originalAiFeatures as never }).eq("id", true);
  await admin.from("tenant_ai_settings").upsert({ tenant_id: run().tenantA.id, enabled: false } as never, { onConflict: "tenant_id" });
});

test("kill switch flipped mid-session: the next draft is refused with the switched-off message and Vertex sees nothing", async ({ page }) => {
  const { visitId, panel } = await newConsult(page);
  await panel.getByLabel("Shorthand notes").fill("c/o fever 3d");
  await setScribeSwitch(false);
  await fetch(`${E2E_VERTEX_STUB_URL}/__requests`, { method: "DELETE" });
  try {
    await panel.getByRole("button", { name: "Draft", exact: true }).click();
    await expect(panel.getByTestId("scribe-failure")).toHaveText("AI drafting is switched off right now. Your notes are unchanged.");
  } finally {
    await setScribeSwitch(true);
  }
  const { count } = (await (await fetch(`${E2E_VERTEX_STUB_URL}/__requests`)).json()) as { count: number };
  expect(count).toBe(0);
  expect(await complaintsOf(visitId)).toEqual([]);
});

test("Vertex hanging: aborted at the timeout, unavailable, notes untouched, quota released", async ({ page }) => {
  test.setTimeout(90_000);
  const { tenantA } = run();
  const { visitId, panel } = await newConsult(page);
  await panel.getByLabel("Shorthand notes").fill("c/o fever 3d; stub-hang");
  await panel.getByRole("button", { name: "Draft", exact: true }).click();
  await expect(panel.getByTestId("scribe-failure")).toHaveText("AI drafting is unavailable right now. Your notes are unchanged.", { timeout: 45_000 });
  expect(await complaintsOf(visitId)).toEqual([]);
  const live = await admin.from("ai_quota_reservations").select("id").eq("tenant_id", tenantA.id).gt("expires_at", new Date().toISOString());
  expect(live.data).toEqual([]);
  const call = await admin.from("ai_calls").select("status").eq("visit_id", visitId);
  expect(call.data).toEqual([{ status: "timeout" }]);
});

test("Vertex answering garbage: could not draft, notes untouched", async ({ page }) => {
  const { visitId, panel } = await newConsult(page);
  await panel.getByLabel("Shorthand notes").fill("c/o fever 3d; stub-garbage");
  await panel.getByRole("button", { name: "Draft", exact: true }).click();
  await expect(panel.getByTestId("scribe-failure")).toHaveText("Could not draft, your notes are unchanged.");
  expect(await complaintsOf(visitId)).toEqual([]);
});
