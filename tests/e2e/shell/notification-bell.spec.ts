/**
 * The bell: the unread count is read when a page opens; the list only when the drawer is opened (it used to be read on every page), and it shows what was
 * written meanwhile. How often the count is read is `tests/notifications/unread-poll.spec.ts`. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { countKongCalls } from "../support/kong-calls";
import { storageStatePath, readRunData } from "../support/run-data";

test.use({ storageState: storageStatePath("receptionist") });

test("a page reads the count, not the list; opening the drawer reads the list, and it is current", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "the reads do not depend on the device");
  const { tenantA } = readRunData();
  const notice = async (title: string) => {
    await getAdminClient()
      .from("in_app_notifications")
      .insert({ tenant_id: tenantA.id, recipient_user_id: tenantA.users.receptionist.id, category: "queue", event_type: "patient_arrived", title, message: "Synthetic notice" })
      .throwOnError();
  };
  const [before, meanwhile] = [`Synthetic before ${randomUUID().slice(0, 8)}`, `Synthetic after ${randomUUID().slice(0, 8)}`];
  await notice(before);

  const load = await countKongCalls(async () => {
    await page.goto("/patients");
    await expect(page.getByRole("button", { name: /^Notifications \([1-9]\d* unread\)$/ })).toBeVisible({ timeout: 15_000 });
    await page.waitForLoadState("networkidle");
  });
  expect(load.serverByPath["GET /rest/v1/in_app_notifications"] ?? 0, "no list read before the drawer is opened").toBe(0);
  expect(load.serverByPath["HEAD /rest/v1/in_app_notifications"], "one count").toBe(1);

  await notice(meanwhile);
  await page.getByRole("button", { name: /^Notifications \(/ }).click();
  await expect(page.getByText(meanwhile)).toBeVisible();
  await expect(page.getByText(before)).toBeVisible();
});
