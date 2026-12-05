/**
 * V2-13c 13C-05 (SUB-COUPON-06; SUB §14.7; T-13C-01, T-13C-06): the portal's Refund action. A platform admin (two factors, aal2)
 * opens a synthetic clinic with an invoiced ₹1,768.82 charge and refunds ₹500 through the payment row's dialog (amount, speed, reason
 * code, reason, a fresh authenticator code):
 *   1. a wrong authenticator code is refused on screen and requests nothing;
 *   2. with a fresh code: one `requested` refund row (channel ui, this admin), one `billing.refund` job, one `refund.requested` audit
 *      row; the same request id sent again (a retried submit) answers the first refund and adds none;
 *   3. the job's provider answer settled (what billing.refund records) → a GST credit note in the CN series, listed on the clinic page.
 * axe clean. Synthetic data only; 0 retries.
 */
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { expectAxeClean } from "../registers/support";
import { seedTenantWithOwner } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { testTag } from "../support/m0-data";
import { createPlatformAdmin, nextCode, signInPlatformAdmin } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

test("@golden 13C-05: refund with a fresh authenticator code → one refund, audit row, credit note", async ({ page }) => {
  test.setTimeout(240_000);
  psql("update public.platform_settings set supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC'), supplier_state = coalesce(supplier_state, '29')");
  const clinic = await seedTenantWithOwner(`E2E Synthetic Platform Refund ${testTag()}`);
  const tag = clinic.tenantId.replace(/-/g, "").slice(0, 12);
  const sub = `sub_E2ePortalRefund${tag}`;
  const payment = `pay_E2ePortalRefund${tag}`;
  psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${clinic.tenantId}', 'Synthetic Portal Refund Pvt Ltd', '29')`);
  psql(`update public.tenant_subscriptions set provider_subscription_id = '${sub}' where tenant_id = '${clinic.tenantId}'`);
  psql(
    `select billing_internal.record_payment('${clinic.tenantId}', jsonb_build_object('id', '${payment}', 'status', 'captured', 'amount_paise', 176882, ` +
      `'at', now() - interval '1 day'), '${sub}', 'upi', now())`,
  );
  const [paymentId] = psql(`select id from public.saas_payments where provider_payment_id = '${payment}'`);

  const admin = await createPlatformAdmin();
  await signInPlatformAdmin(page, admin);
  await page.goto(`/platform/tenants/${clinic.tenantId}`);
  await awaitHydrated(page, `[data-platform-tenant="${clinic.tenantId}"]`);

  const openRefund = async () => {
    await page.getByRole("button", { name: /^Refund ₹1,768.82 of / }).click();
    const dialog = page.locator("[data-refund-dialog]");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/^Amount/).fill("500");
    await dialog.getByLabel(/^Category/).selectOption("goodwill");
    await dialog.getByLabel(/^Reason/).fill("Synthetic: goodwill for a slow start");
    return dialog;
  };

  await test.step("a wrong authenticator code is refused and requests nothing", async () => {
    const dialog = await openRefund();
    await dialog.getByLabel(/^Authenticator code/).fill("000000");
    await dialog.getByRole("button", { name: "Refund", exact: true }).click();
    await expect(dialog.getByText("That authenticator code didn't work.", { exact: false })).toBeVisible();
    expect(psql(`select count(*) from billing_internal.saas_refunds where saas_payment_id = '${paymentId}'`)).toEqual(["0"]);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
  });

  let refundId = "";
  await test.step("a fresh code refunds ₹500 once, audited", async () => {
    const dialog = await openRefund();
    await expectAxeClean(page, "refund dialog");
    await dialog.getByLabel(/^Authenticator code/).fill(await nextCode(admin.secret, admin.used));
    await dialog.getByRole("button", { name: "Refund", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const rows = psql(
      `select id || '|' || amount_paise || '|' || status || '|' || channel || '|' || requested_by || '|' || reason_code ` +
        `from billing_internal.saas_refunds where saas_payment_id = '${paymentId}'`,
    );
    expect(rows).toHaveLength(1);
    const [id, amount, status, channel, by, code] = rows[0]!.split("|");
    expect([amount, status, channel, by, code]).toEqual(["50000", "requested", "ui", admin.userId, "goodwill"]);
    refundId = id!;
    expect(psql(`select count(*) from ops.jobs where kind = 'billing.refund' and dedupe_key = 'billing.refund:${refundId}'`)).toEqual(["1"]);
    expect(
      psql(`select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'refund.requested' and target_tenant_id = '${clinic.tenantId}'`),
    ).toEqual(["1"]);
    // The same request id again (a retried submit): the first refund answers, nothing new is requested.
    const [requestId] = psql(`select request_id from private.platform_refund_requests where (result ->> 'refund_id')::uuid = '${refundId}'`);
    const [replayed] = psql(
      `select platform.refund_payment_once('${clinic.tenantId}', '${paymentId}', 50000, 'normal', 'goodwill', 'x', '${requestId}', '${admin.userId}') ->> 'replayed'`,
    );
    expect(replayed).toBe("true");
    expect(psql(`select count(*) from billing_internal.saas_refunds where saas_payment_id = '${paymentId}'`)).toEqual(["1"]);
  });

  await test.step("the provider's answer settled → a credit note on the clinic page", async () => {
    psql(`delete from ops.jobs where dedupe_key = 'billing.refund:${refundId}'`);
    psql(
      `select billing_internal.settle_refund(jsonb_build_object('id', 'rfnd_E2ePortal${tag}', 'payment_id', '${payment}', 'amount', 50000, ` +
        `'status', 'processed', 'receipt', r.idempotency_key), now()) from billing_internal.saas_refunds r where r.id = '${refundId}'`,
    );
    const [note] = psql(`select number from public.saas_invoices where tenant_id = '${clinic.tenantId}' and doc_type = 'credit_note'`);
    expect(note).toMatch(/^CQ\/CN\/\d{4}-\d{2}\/\d{6}$/);
    await page.reload();
    await awaitHydrated(page, `[data-platform-tenant="${clinic.tenantId}"]`);
    await expect(page.locator('section[aria-labelledby="tenant-invoices"]').getByText(note!)).toBeVisible();
    await expectAxeClean(page, "tenant detail after refund");
  });
});
