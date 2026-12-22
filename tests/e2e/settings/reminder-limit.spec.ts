/**
 * CLQ-16 (PO 2026-12-11): the appointment-reminder limit as the clinic sees it, on every device project (a fresh synthetic clinic per
 * test, so the projects never share a clinic setting).
 *
 * 1. Owner, Settings → Clinic: "This month: 4 of 5 appointment reminders sent" counts reminders only (three booking confirmations and a
 *    receipt sent the same month do not count), the wording says reminders at the limit are skipped (not sent later) and other messages
 *    still go, the 80 % notice shows; one more reminder and the limit notice shows instead. The card links the missed-reminder list.
 * 2. Receptionist: Schedule → "Missed reminders" lists the coming appointment whose reminder was skipped at the limit, with the patient's
 *    name, the time, the reason and the phone; an appointment whose reminder was not needed (VISIT_CHANGED) is not listed.
 * axe (0 serious or critical) on the card and the list; no horizontal scroll at 360 px. Synthetic data only; 0 retries.
 */
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { addMemberToTenant, seedTenantWithOwner, seededUserPassword, type SeededTenant } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { settleAnimations } from "../support/settle";
import { testTag } from "../support/m0-data";
import { isPhone } from "../support/schedule-page";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const id = (v: string) => {
  if (!UUID.test(v)) throw new Error("not a uuid");
  return v;
};

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto("/login");
  const submit = page.getByRole("button", { name: "Sign in", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seededUserPassword());
  await submit.click();
  await page.waitForURL((u) => u.pathname === "/today", { timeout: 30_000 });
}

async function axeAndWidth(page: Page, selector: string) {
  const original = page.viewportSize();
  for (const width of [360, original?.width ?? 1280]) {
    await page.setViewportSize({ width, height: original?.height ?? 900 });
    await settleAnimations(page);
    const axe = await new AxeBuilder({ page }).include(selector).withTags(TAGS).analyze();
    expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${width}:${v.id}`)).toEqual([]);
    if (width === 360) {
      const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(scrolls, "horizontal scroll at 360px").toBe(false);
    }
  }
  if (original) await page.setViewportSize(original);
}

async function seedPatient(clinic: SeededTenant, name: string, phone: string): Promise<string> {
  const { data, error } = await getAdminClient()
    .from("patients")
    .insert({ tenant_id: clinic.tenantId, full_name: name, phone, sex: "other", created_by: clinic.userId })
    .select("id")
    .single();
  if (error || !data) throw new Error(`seed patient failed: ${error?.code}`);
  return data.id;
}

function messages(clinic: SeededTenant, patientId: string, type: string, n: number) {
  psql(
    `insert into public.communication_queue (tenant_id, patient_id, channel, message_type, template_id, status, sent_at) ` +
      `select '${id(clinic.tenantId)}', '${id(patientId)}', 'whatsapp', '${type}', '${type}', 'sent', now() from generate_series(1, ${n})`,
  );
}

test("@golden CLQ-16 owner: the card counts reminders only, says skipped (not paused) and that other messages go; 80 % then limit notice", async ({ page }) => {
  test.setTimeout(120_000);
  const owner = await seedTenantWithOwner(`E2E Synthetic Reminder Limit ${testTag()}`);
  psql(`insert into public.tenant_messaging_config (tenant_id, monthly_quota) values ('${id(owner.tenantId)}', 5)`);
  const patient = await seedPatient(owner, `E2E Synthetic Reminder Patient ${testTag()}`, "+919000016681");
  messages(owner, patient, "appointment_booked", 3);
  messages(owner, patient, "receipt_issued", 1);
  messages(owner, patient, "appointment_reminder", 4);

  await signIn(page, owner.userEmail);
  await page.goto("/settings/clinic");
  const card = page.locator("[data-reminder-settings]");
  await expect(card.getByRole("heading", { name: "Appointment reminders" })).toBeVisible({ timeout: 20_000 });
  const usage = card.locator("[data-reminder-usage]");
  await expect(usage).toContainText("This month: 4 of 5 appointment reminders sent.");
  await expect(usage).toContainText("Only automated appointment reminders count.");
  await expect(usage).toContainText("At the limit, reminders that come due are skipped, not sent later; booking confirmations, receipts and other messages still go.");
  await expect(usage).not.toContainText("pause");
  await expect(card.getByText("4 of 5 appointment reminders used this month.", { exact: false })).toBeVisible();
  await expect(card.getByRole("link", { name: "See missed reminders" })).toHaveAttribute("href", "/schedule/missed-reminders");
  await axeAndWidth(page, "[data-reminder-settings]");

  messages(owner, patient, "appointment_reminder", 1);
  await page.reload();
  await expect(card.getByText(
    "This month's appointment reminder limit (5) is reached. Reminders that come due are skipped until next month and are not sent later. Booking confirmations, receipts and other messages still go.",
  )).toBeVisible({ timeout: 20_000 });
  await expect(card.getByText("appointment reminders used this month.", { exact: false })).toHaveCount(0);
  await expect(usage).toContainText("This month: 5 of 5 appointment reminders sent.");
});

test("@golden CLQ-16 receptionist: Missed reminders lists the appointment skipped at the limit with name, time, reason and phone", async ({ page }) => {
  test.setTimeout(120_000);
  const owner = await seedTenantWithOwner(`E2E Synthetic Missed Reminders ${testTag()}`);
  const receptionist = await addMemberToTenant(owner.tenantId, "receptionist");
  const name = `E2E Synthetic Call Patient ${testTag()}`;
  const patient = await seedPatient(owner, name, "+919000016682");
  const other = await seedPatient(owner, `E2E Synthetic Moved Patient ${testTag()}`, "+919000016683");
  // Tomorrow 10:30 IST, so the list's date and time are fixed text.
  const ymd = psql(`select to_char((now() at time zone 'Asia/Kolkata')::date + 1, 'YYYY-MM-DD')`)[0]!;
  const at = psql(`select to_char(('${ymd} 10:30'::timestamp at time zone 'Asia/Kolkata') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`)[0]!;
  const visitOf = (patientId: string) =>
    psql(
      `insert into public.visits (tenant_id, patient_id, doctor_id, origin_type, status, scheduled_at, is_overbooked, estimated_duration_minutes, created_by) ` +
        `values ('${id(owner.tenantId)}', '${id(patientId)}', '${id(owner.userId)}', 'scheduled', 'booked', '${at}', true, 15, '${id(owner.userId)}') returning id`,
    )[0]!;
  const skipped = visitOf(patient);
  const changed = visitOf(other);
  psql(
    `insert into public.appointment_reminders (tenant_id, visit_id, window_h, scheduled_at, due_at, status, reason) values ` +
      `('${id(owner.tenantId)}', '${id(skipped)}', 24, '${at}', '${at}'::timestamptz - interval '24 hours', 'skipped', 'QUOTA_EXCEEDED'), ` +
      `('${id(owner.tenantId)}', '${id(changed)}', 24, '${at}', '${at}'::timestamptz - interval '24 hours', 'cancelled', 'VISIT_CHANGED')`,
  );

  await signIn(page, receptionist.userEmail);
  await page.goto("/schedule");
  // Below 768 px (CLQ-34) the link is in the Schedule head's ⋯ menu, with the count.
  if (isPhone(page)) await page.getByRole("button", { name: /^More options/ }).click({ timeout: 20_000 });
  const link = page.locator('[data-schedule-action="missed-reminders"]');
  await expect(link).toBeVisible({ timeout: 20_000 });
  await expect(link).toHaveAttribute("href", "/schedule/missed-reminders");
  if (isPhone(page)) await expect(link).toHaveText("Missed reminders (1)");

  await page.goto("/schedule/missed-reminders");
  const list = page.locator("[data-missed-reminders]");
  await expect(list.getByRole("heading", { level: 1, name: "Missed reminders" })).toBeVisible({ timeout: 20_000 });
  const row = list.locator(`[data-missed-reminder="${skipped}"]`);
  await expect(row.getByRole("link", { name })).toHaveAttribute("href", `/patients/${patient}`);
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const dateText = `${d} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]} ${y}`;
  await expect(row).toContainText(`${dateText}, 10:30 am`);
  await expect(row).toContainText("Skipped: this month's reminder limit was reached");
  await expect(row.getByRole("link", { name: "+919000016682" })).toHaveAttribute("href", "tel:+919000016682");
  await expect(list.locator(`[data-missed-reminder="${changed}"]`)).toHaveCount(0);
  await axeAndWidth(page, "[data-missed-reminders]");
});
