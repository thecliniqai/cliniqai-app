/**
 * V2-13c 13C-02 (SUB-09 Plans & prices, D-13 ops panels; SUB §7, §9.3), desktop-first. A platform admin (two factors, aal2):
 *   1. opens Plans & prices from the nav (axe clean);
 *   2. adds a price version for `ai_voice_receptionist` (GST-exclusive base ₹999, 18 %, a synthetic provider plan id): the DB row
 *      has the base, rate and derived charge (₹1,178.82), and the page lists it;
 *   3. switches `ai_assist` to purchasable: refused on screen ("This product has no active price with a provider plan, so it
 *      can't be sold yet.") and the DB is unchanged;
 *   4. changes the Standard plan's renewal grace by one day: the DB value changes (no deploy), a `catalogue.set_plan_terms` audit
 *      row (channel ui) carries before/after, and the page shows it;
 *   5. on Ops (axe clean), replays a seeded dead job with a reason: the job is pending again and a `ops.replay_dead_letter` audit
 *      row exists.
 * Synthetic data only; 0 retries. afterAll removes the price version, the dead job and restores the Standard grace (the run
 * teardown removes the users and the run's audit rows).
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { expectAxeClean } from "../registers/support";
import { psql } from "../../helpers/sql";
import { createPlatformAdmin, signInPlatformAdmin } from "./support";
import type { Locator, Page } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] } });

const providerPlan = `plan_E2E13C${Date.now()}`;
const deadJob = randomUUID();
let originalRenewalGrace: string | null = null;

test.afterAll(() => {
  psql(`delete from public.plan_prices where provider_plan_id = '${providerPlan}'`);
  psql(`delete from ops.jobs where id = '${deadJob}'`);
  if (originalRenewalGrace !== null) psql(`update public.plans set renewal_grace_days = ${Number(originalRenewalGrace)} where code = 'standard'`);
});

async function submitDialog(page: Page, attr: string, fill: (dialog: Locator) => Promise<void>, submit: string): Promise<Locator> {
  const dialog = page.locator(`[data-${attr}]`);
  await expect(dialog).toBeVisible();
  await fill(dialog);
  await dialog.getByRole("button", { name: submit, exact: true }).click();
  return dialog;
}

test("@golden 13C-02: price version, availability refused, renewal grace, dead-letter replay", async ({ page }) => {
  test.setTimeout(300_000);
  const admin = await createPlatformAdmin();
  await signInPlatformAdmin(page, admin);

  await page.getByRole("navigation", { name: "Platform sections" }).getByRole("link", { name: "Plans & prices" }).click();
  await page.waitForURL((url) => url.pathname === "/platform/plans");
  await awaitHydrated(page, "[data-platform-plans]");
  await expectAxeClean(page, "plans and prices");

  await test.step("add a price version for ai_voice_receptionist", async () => {
    await page.getByRole("button", { name: "Add price version" }).click();
    const dialog = await submitDialog(
      page,
      "add-price-dialog",
      async (d) => {
        await d.getByLabel(/^Product/).selectOption("ai_voice_receptionist");
        await d.getByLabel(/^Base amount/).fill("999");
        await d.getByLabel(/^GST rate/).fill("18");
        await d.getByLabel(/^Provider plan ID/).fill(providerPlan);
        await expect(d.locator("[data-action-preview]")).toHaveText("Charge ₹1,178.82 (₹999 + 18% GST)");
      },
      "Add price version",
    );
    await expect(dialog).toHaveCount(0);
    expect(
      psql(
        `select pp.base_amount_paise || ',' || pp.tax_rate_bp || ',' || pp.charge_amount_paise || ',' || (pp.active_until is null) from public.plan_prices pp join public.plans p on p.id = pp.plan_id where p.code = 'ai_voice_receptionist' and pp.provider_plan_id = '${providerPlan}'`,
      ),
    ).toEqual(["99900,1800,117882,true"]);
    expect(psql(`select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'catalogue.create_plan_price' and channel = 'ui'`)).toEqual(["1"]);
    await expect(page.locator('[data-plan="ai_voice_receptionist"] [data-price-row]').filter({ hasText: "₹1,178.82" })).toHaveCount(1);
  });

  await test.step("making ai_assist purchasable is refused without a provider-plan price", async () => {
    const before = psql(`select purchasable || ',' || visibility from public.plans where code = 'ai_assist'`);
    await page.locator('[data-plan="ai_assist"]').getByRole("button", { name: "Change availability of AI Assist" }).click();
    const dialog = await submitDialog(
      page,
      "availability-dialog",
      async (d) => {
        await d.getByRole("checkbox", { name: "Purchasable (clinics can buy it)" }).click();
      },
      "Save availability",
    );
    await expect(dialog.getByRole("alert")).toHaveText("This product has no active price with a provider plan, so it can't be sold yet.");
    await expectAxeClean(page, "availability refusal dialog");
    expect(psql(`select purchasable || ',' || visibility from public.plans where code = 'ai_assist'`)).toEqual(before);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
  });

  await test.step("change the Standard plan's renewal grace", async () => {
    originalRenewalGrace = psql(`select renewal_grace_days from public.plans where code = 'standard'`)[0]!;
    const next = Number(originalRenewalGrace) >= 30 ? Number(originalRenewalGrace) - 1 : Number(originalRenewalGrace) + 1;
    const plan = page.locator('[data-plan="standard"]');
    await plan.getByRole("button", { name: "Edit trial and grace of Standard" }).click();
    const dialog = await submitDialog(
      page,
      "terms-dialog",
      async (d) => {
        await d.getByLabel(/^Renewal grace/).fill(String(next));
        await expect(d.locator("[data-action-preview]")).toHaveText(`Renewal grace (days): ${originalRenewalGrace} → ${next}`);
        await d.getByLabel(/^Reason/).fill("Synthetic: longer grace for UPI mandate retries");
      },
      "Save trial and grace",
    );
    await expect(dialog).toHaveCount(0);
    expect(psql(`select renewal_grace_days from public.plans where code = 'standard'`)).toEqual([String(next)]);
    expect(
      psql(
        `select (payload -> 'before' ->> 'renewal_grace_days') || ',' || (payload -> 'after' ->> 'renewal_grace_days') from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'catalogue.set_plan_terms' and channel = 'ui'`,
      ),
    ).toEqual([`${originalRenewalGrace},${next}`]);
    await expect(plan.locator("[data-plan-renewal-grace]")).toHaveText(String(next));
  });

  await test.step("replay a seeded dead job on Ops", async () => {
    psql(
      `insert into ops.jobs (id, kind, payload, status, attempts, max_attempts, last_error, dedupe_key, finished_at, run_at) values ('${deadJob}', 'synthetic.platform_replay', '{}'::jsonb, 'dead', 5, 5, 'E2E_SYNTHETIC: refused', 'e2e:platform_replay:${deadJob}', now(), now() + interval '1 day')`,
    );
    await page.getByRole("navigation", { name: "Platform sections" }).getByRole("link", { name: "Ops" }).click();
    await page.waitForURL((url) => url.pathname === "/platform/ops");
    await awaitHydrated(page, "[data-platform-ops]");
    await expectAxeClean(page, "ops");
    const row = page.locator(`[data-dead-job="${deadJob}"]`);
    await expect(row).toContainText("E2E_SYNTHETIC");
    await row.getByRole("button", { name: "Replay job synthetic.platform_replay" }).click();
    const dialog = await submitDialog(
      page,
      "replay-dialog",
      async (d) => {
        await d.getByLabel(/^Reason/).fill("Synthetic: provider outage over");
      },
      "Replay job",
    );
    await expect(dialog).toHaveCount(0);
    await expect(row).toHaveCount(0);
    expect(psql(`select status || ',' || attempts from ops.jobs where id = '${deadJob}'`)).toEqual(["pending,0"]);
    expect(
      psql(`select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'ops.replay_dead_letter' and payload ->> 'job_id' = '${deadJob}'`),
    ).toEqual(["1"]);
  });
});
