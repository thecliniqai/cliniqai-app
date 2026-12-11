/**
 * CLQ-16 (PO 2026-12-11): the platform portal's appointment-reminder control on the tenant page. A platform admin (two factors, aal2)
 * opens a synthetic clinic (no messaging config yet: the 300 default) with 2 reminders sent this month and, each through its dialog with
 * a required reason and a before/after preview:
 *   1. adds 50 reminders for this month: the clinic's config row holds 50 credits for this month, one `messaging.add_reminder_credits`
 *      audit row (channel ui, this admin, the reason) exists, the page reads "Limit this month 350";
 *   2. sets the monthly limit to 500: monthly_quota is 500, one `messaging.set_reminder_limit` audit row with before 300 / after 500,
 *      the page reads 550.
 * The submit stays disabled without a reason. axe clean; no horizontal scroll at 360 px. Synthetic data only; 0 retries.
 */
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { expectAxeClean } from "../registers/support";
import { seedTenantWithOwner } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { createPlatformAdmin, signInPlatformAdmin } from "./support";
import type { Locator, Page } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] } });

async function runDialog(page: Page, dialogAttr: string, reason: string, fill: (dialog: Locator) => Promise<void>, submit: string): Promise<void> {
  const dialog = page.locator(`[data-${dialogAttr}]`);
  await expect(dialog).toBeVisible();
  await fill(dialog);
  const button = dialog.getByRole("button", { name: submit, exact: true });
  await expect(button).toBeDisabled();
  await dialog.getByLabel(/^Reason/).fill(reason);
  await button.click();
  await expect(dialog).toHaveCount(0);
}

test("@golden CLQ-16: a platform admin adds reminders for this month and raises the monthly limit; both audited", async ({ page }) => {
  test.setTimeout(240_000);
  const clinic = await seedTenantWithOwner(`E2E Synthetic Reminder Control ${Date.now()}`);
  const patient = psql(
    `insert into public.patients (tenant_id, full_name, phone, sex, created_by) values ('${clinic.tenantId}', 'E2E Synthetic Reminder Control Patient', ` +
      `'+919000016691', 'other', '${clinic.userId}') returning id`,
  )[0]!;
  psql(
    `insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, sent_at) ` +
      `select '${clinic.tenantId}', '${patient}', 'whatsapp', 'appointment_reminder', 'appointment_reminder', 'sent', now() from generate_series(1, 2)`,
  );

  const admin = await createPlatformAdmin();
  await signInPlatformAdmin(page, admin);
  await page.goto(`/platform/tenants/${clinic.tenantId}`);
  await awaitHydrated(page, `[data-platform-tenant="${clinic.tenantId}"]`);
  const section = page.locator("[data-tenant-reminders]");
  await expect(section.getByRole("heading", { name: "Appointment reminders" })).toBeVisible();
  await expect(section.locator("[data-reminder-sent]")).toHaveText("2");
  await expect(section.locator("[data-reminder-monthly-limit]")).toHaveText("300");
  await expect(section.locator("[data-reminder-limit]")).toHaveText("300");

  await test.step("add 50 reminders for this month", async () => {
    await section.getByRole("button", { name: "Add reminders this month" }).click();
    await runDialog(page, "add-reminder-credits-dialog", "Synthetic: busy vaccination week", async (dialog) => {
      await dialog.getByLabel(/^Extra reminders/).fill("50");
      await expect(dialog.locator("[data-action-preview]")).toHaveText("Limit this month: 300 → 350");
    }, "Add reminders");
    expect(
      psql(
        `select reminder_credits || ':' || (reminder_credits_month = date_trunc('month', now() at time zone 'Asia/Kolkata')::date) ` +
          `from public.tenant_messaging_config where tenant_id = '${clinic.tenantId}'`,
      ),
    ).toEqual(["50:true"]);
    expect(
      psql(
        `select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and channel = 'ui' and action = 'messaging.add_reminder_credits' ` +
          `and target_tenant_id = '${clinic.tenantId}' and payload ->> 'reason' = 'Synthetic: busy vaccination week'`,
      ),
    ).toEqual(["1"]);
    await expect(section.locator("[data-reminder-credits]")).toHaveText("50");
    await expect(section.locator("[data-reminder-limit]")).toHaveText("350");
  });

  await test.step("set the monthly limit to 500", async () => {
    await section.getByRole("button", { name: "Set monthly limit" }).click();
    await runDialog(page, "set-reminder-limit-dialog", "Synthetic: large clinic", async (dialog) => {
      await dialog.getByLabel(/^Monthly limit/).fill("500");
      await expect(dialog.locator("[data-action-preview]")).toHaveText("Monthly limit: 300 → 500");
    }, "Save limit");
    expect(psql(`select monthly_quota from public.tenant_messaging_config where tenant_id = '${clinic.tenantId}'`)).toEqual(["500"]);
    expect(
      psql(
        `select (payload #>> '{before,monthly_limit}') || '>' || (payload #>> '{after,monthly_limit}') from public.platform_audit_log ` +
          `where actor_id = '${admin.userId}' and action = 'messaging.set_reminder_limit' and target_tenant_id = '${clinic.tenantId}'`,
      ),
    ).toEqual(["300>500"]);
    await expect(section.locator("[data-reminder-monthly-limit]")).toHaveText("500");
    await expect(section.locator("[data-reminder-limit]")).toHaveText("550");
  });

  await expectAxeClean(page, "tenant detail with the reminder section");
  const original = page.viewportSize();
  await page.setViewportSize({ width: 360, height: original?.height ?? 800 });
  await expect(section).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), "horizontal scroll at 360px").toBe(false);
  await expectAxeClean(page, "tenant detail at 360 px");
  if (original) await page.setViewportSize(original);
});
