/**
 * V2-12A 12A-05 (D-11, D-16, P2-09): secrets on the developer settings page are shown once.
 *   1. The owner creates a voice-bot key (preset "Voice bot (appointments)"): the key is shown once in the dialog; after it
 *      closes, the list shows `clq_live_…<last4>` and the four appointment scopes, and the key is nowhere on the page, not
 *      even after a reload.
 *   2. The owner adds a webhook endpoint: its signing secret is shown once; the list shows `whsec_…<last4>` only; "Rotate
 *      secret" shows a new secret once (with the 24 h note), the list then shows the new last4 and the previous secret's
 *      validity, and neither secret is on the page afterwards. Delete (11-06) asks in an AlertDialog; Keep changes nothing,
 *      Delete removes the endpoint (DOM after reload and the row).
 * Each time the new UI is checked at 360, 820 and 1280 px: 0 serious/critical axe violations (WCAG 2.0/2.1/2.2 A+AA) in the
 * sections and the dialog, no horizontal scroll at 360 px; screenshots attached. Runs on desktop-chrome and pixel-7.
 * V2-11 11-07 (D-11): key and webhook changes are recent-auth actions. Each test works on an owner device of its own whose password proof is
 * 11 minutes old (support/reauth.ts; the shared storage state stays untouched): the first change opens the re-auth dialog every run, the
 * spec completes it, and the later changes of the same test run on the fresh proof.
 * Synthetic data only; the rows are removed after each test.
 */
import { randomBytes } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import type { Browser, Page, TestInfo } from "@playwright/test";
import { expect, test } from "../fixtures";
import { run } from "../support/m0-data";
import { runPassword, storageStatePath } from "../support/run-data";
import { completePasswordReauth, staleDevice } from "../support/reauth";
import { settleAnimations } from "../support/settle";
import { psql } from "../../helpers/sql";

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const BLOCKING = new Set(["serious", "critical"]);
const WIDTHS = [
  { width: 360, height: 780 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
];

async function axeClean(page: Page, testInfo: TestInfo, name: string, selector: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(TAGS).include(selector).analyze();
  await testInfo.attach(`axe-${name}.json`, { body: JSON.stringify(results.violations, null, 2), contentType: "application/json" });
  const blocking = results.violations
    .filter((v) => BLOCKING.has(v.impact ?? ""))
    .map((v) => ({ id: v.id, help: v.help, targets: v.nodes.map((n) => n.target.join(" ")) }));
  expect(blocking, `serious/critical axe violations in ${selector}`).toEqual([]);
}

async function atEveryWidth(page: Page, testInfo: TestInfo, name: string, selectors: string[]): Promise<void> {
  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    // V2-12B forward-fix (CI 46281846299, pixel-7): a width change moves the dialog between its sheet and centred forms with a transition;
    // axe read the colours mid-fade (color-contrast on the dialog's text and button). Measure once nothing is animating.
    await settleAnimations(page);
    for (const sel of selectors) await axeClean(page, testInfo, `${name}-${testInfo.project.name}-${size.width}-${sel.replace(/\W/g, "")}`, sel);
    await testInfo.attach(`screenshot-${name}-${testInfo.project.name}-${size.width}.png`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
    if (size.width === 360) {
      const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      expect(scrolls, `horizontal scroll at 360px (${name})`).toBe(false);
    }
  }
  await page.setViewportSize(WIDTHS[2]);
}

/** Reads the secret the one-time dialog shows, checks the dialog at every width, and closes it. */
async function readOnce(page: Page, testInfo: TestInfo, name: string, pattern: RegExp): Promise<string> {
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const secret = (await dialog.getByTestId("revealed-secret").innerText()).trim();
  expect(secret).toMatch(pattern);
  await atEveryWidth(page, testInfo, name, ['[role="dialog"]']);
  await dialog.getByRole("button", { name: "Done, I have saved it" }).click();
  await expect(dialog).toBeHidden();
  return secret;
}

async function expectNowhere(page: Page, secrets: string[]): Promise<void> {
  const html = await page.content();
  for (const s of secrets) expect(html.includes(s), "a secret is still in the page").toBe(false);
}

test.use({ storageState: storageStatePath("owner") });

const created: { keyName?: string; endpoint?: string } = {};

test.afterEach(() => {
  if (created.keyName) psql(`delete from public.api_keys where name = '${created.keyName}'`);
  if (created.endpoint) psql(`delete from public.webhook_subscriptions where endpoint_url = '${created.endpoint}'`);
  created.keyName = undefined;
  created.endpoint = undefined;
});

async function ownerDevice(browser: Browser) {
  return staleDevice(browser, { email: run().tenantA.users.owner.email, password: runPassword() });
}

test("the owner creates a voice-bot key: shown once, then the list shows last4 and the scopes only", async ({ browser }, testInfo) => {
  test.setTimeout(150_000);
  const device = await ownerDevice(browser);
  try {
    await createKeyJourney(device.page, testInfo);
  } finally {
    await device.context.close();
  }
});

async function createKeyJourney(page: Page, testInfo: TestInfo): Promise<void> {
  const name = `Synthetic voice bot ${randomBytes(3).toString("hex")}`;
  created.keyName = name;
  await page.setViewportSize(WIDTHS[2]);
  await page.goto("/settings/developer");
  await expect(page.getByRole("heading", { name: "Voice-bot API" })).toBeVisible();

  await page.locator("#api-keys").getByRole("button", { name: "Create API key" }).first().click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Key name").fill(name);
  await expect(form.getByRole("radio", { name: "Voice bot (appointments)" })).toBeChecked();
  await atEveryWidth(page, testInfo, "create-key-dialog", ['[role="dialog"]']);
  await form.getByRole("button", { name: "Create key" }).click();
  await completePasswordReauth(page, runPassword());

  const key = await readOnce(page, testInfo, "key-reveal", /^clq_live_[0-9a-f]{48}$/);
  const row = page.locator("#api-keys").getByRole("row").filter({ hasText: name });
  await expect(row.getByTestId("api-key-last4")).toHaveText(`clq_live_…${key.slice(-4)}`);
  for (const scope of ["slots:read", "appointments:read", "appointments:write", "patients:lookup"]) await expect(row).toContainText(scope);
  await expectNowhere(page, [key]);

  // The database holds the hash and the last four characters, never the key.
  expect(psql(`select last4 || '|' || array_to_string(scopes, ',') from public.api_keys where name = '${name}'`)).toEqual([
    `${key.slice(-4)}|slots:read,appointments:read,appointments:write,patients:lookup`,
  ]);

  await page.reload();
  await expect(page.locator("#api-keys").getByRole("row").filter({ hasText: name }).getByTestId("api-key-last4")).toHaveText(`clq_live_…${key.slice(-4)}`);
  await expectNowhere(page, [key]);
  await atEveryWidth(page, testInfo, "developer-keys", ["#api-access", "#api-keys"]);
}

test("the owner adds a webhook: its secret is shown once; the list is masked; rotate shows a new one once", async ({ browser }, testInfo) => {
  test.setTimeout(150_000);
  const device = await ownerDevice(browser);
  try {
    await webhookJourney(device.page, testInfo);
  } finally {
    await device.context.close();
  }
});

async function webhookJourney(page: Page, testInfo: TestInfo): Promise<void> {
  const endpoint = `https://e2e-secret-${randomBytes(4).toString("hex")}.example.test/hook`;
  created.endpoint = endpoint;
  await page.setViewportSize(WIDTHS[2]);
  await page.goto("/settings/developer");

  await page.locator("#webhook-subscriptions").getByRole("button", { name: "Add Webhook Endpoint" }).first().click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Endpoint URL").fill(endpoint);
  await form.getByRole("checkbox", { name: /appointment\.cancelled/ }).check();
  await form.getByRole("button", { name: "Save Endpoint Subscription" }).click();
  await completePasswordReauth(page, runPassword());

  const first = await readOnce(page, testInfo, "webhook-reveal", /^whsec_[0-9a-f]{48}$/);
  const row = page.locator("#webhook-subscriptions").getByRole("row").filter({ hasText: endpoint });
  await expect(row.getByTestId("webhook-secret-last4")).toHaveText(`whsec_…${first.slice(-4)}`);
  await expectNowhere(page, [first]);

  await row.getByRole("button", { name: `Rotate the signing secret of ${endpoint}` }).click();
  await expect(page.getByRole("dialog")).toContainText("The previous secret keeps working for 24 hours");
  const second = await readOnce(page, testInfo, "webhook-rotate-reveal", /^whsec_[0-9a-f]{48}$/);
  expect(second).not.toBe(first);
  await expect(row.getByTestId("webhook-secret-last4")).toHaveText(`whsec_…${second.slice(-4)}`);
  await expect(row).toContainText("Previous secret valid until");
  await expectNowhere(page, [first, second]);

  await page.reload();
  const reloaded = page.locator("#webhook-subscriptions").getByRole("row").filter({ hasText: endpoint });
  await expect(reloaded.getByTestId("webhook-secret-last4")).toHaveText(`whsec_…${second.slice(-4)}`);
  await expectNowhere(page, [first, second]);
  await atEveryWidth(page, testInfo, "developer-webhooks", ["#webhook-subscriptions"]);

  // V2-11 11-06 (M5): the delete asks in an AlertDialog (was window.confirm). "Keep endpoint" changes nothing; "Delete endpoint"
  // removes the row, also after a reload, and from the database.
  await reloaded.getByRole("button", { name: "Delete webhook subscription" }).click();
  const ask = page.getByRole("alertdialog", { name: "Delete webhook endpoint?" });
  await expect(ask).toContainText(endpoint);
  await atEveryWidth(page, testInfo, "webhook-delete-ask", ['[role="alertdialog"]']);
  await ask.getByRole("button", { name: "Keep endpoint" }).click();
  await expect(ask).toBeHidden();
  expect(psql(`select count(*) from public.webhook_subscriptions where endpoint_url = '${endpoint}'`)).toEqual(["1"]);
  await reloaded.getByRole("button", { name: "Delete webhook subscription" }).click();
  await page.getByRole("alertdialog", { name: "Delete webhook endpoint?" }).getByRole("button", { name: "Delete endpoint" }).click();
  await expect(page.locator("#webhook-subscriptions").getByRole("row").filter({ hasText: endpoint })).toHaveCount(0);
  await expect.poll(() => psql(`select count(*) from public.webhook_subscriptions where endpoint_url = '${endpoint}'`)).toEqual(["0"]);
  await page.reload();
  await expect(page.locator("#webhook-subscriptions")).toBeVisible();
  await expect(page.locator("#webhook-subscriptions").getByRole("row").filter({ hasText: endpoint })).toHaveCount(0);
}
