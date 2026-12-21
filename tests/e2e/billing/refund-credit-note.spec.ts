/**
 * V2-13b 13B-07 (SUB §14.7, §14.10 item 5; SUB-COUPON-04/05), against the in-process Fake provider: an active clinic's ₹1,768.82
 * charge is invoiced; the platform admin refunds ₹500 with the SQL RPC (`platform.refund_payment`, actor rule); the refund job's
 * provider answer is settled (what billing.refund records), a GST credit note in the CN series follows (taxable by the invoice's own
 * ratio). The owner's Plan & billing lists "Credit note CQ/CN/…" with ₹500 and its PDF downloads (owner, private, no-store) and
 * reads "Credit note", "Against invoice …". Access does not change. axe at 360/820/1280. Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { psql } from "../../helpers/sql";
import { seedTenantWithOwner, seededUserPassword } from "../../helpers/tenants";
import { uiSignIn } from "../support/password-journeys";
import { testTag } from "../support/m0-data";
import { axeAtWidths, platformAdmin } from "../support/coupons";

test.use({ storageState: { cookies: [], origins: [] } });

test("partial refund via the SQL RPC → credit note row and PDF for the owner; access unchanged", async ({ page, request }) => {
  // The intra-state split below needs a Karnataka supplier; set it here rather than rely on another spec having run first (13C-05:
  // failed on a freshly reset lane, CGST/SGST 0, IGST taken).
  psql("update public.platform_settings set supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC'), supplier_state = coalesce(supplier_state, '29')");
  const owner = await seedTenantWithOwner(`E2E Synthetic Refund ${testTag()}`);
  const tag = owner.tenantId.replace(/-/g, "").slice(0, 12);
  const sub = `sub_E2eRefund${tag}`;
  const payment = `pay_E2eRefund${tag}`;
  psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${owner.tenantId}', 'Synthetic Refund Clinic Pvt Ltd', '29')`);
  psql(`update public.tenant_subscriptions set provider_subscription_id = '${sub}' where tenant_id = '${owner.tenantId}'`);
  psql(
    `select billing_internal.record_payment('${owner.tenantId}', jsonb_build_object('id', '${payment}', 'status', 'captured', 'amount_paise', 176882, ` +
      `'at', now() - interval '1 day'), '${sub}', 'upi', now())`,
  );
  const before = psql(`select billing_internal.tenant_access_level('${owner.tenantId}', now()) || '|' || status from public.tenant_subscriptions where tenant_id = '${owner.tenantId}'`)[0];

  const admin = platformAdmin(owner.userId);
  const [refundId] = psql(
    `select platform.refund_payment(p.id, 50000, 'normal', 'goodwill', 'E2E synthetic goodwill', '${admin}') ->> 'refund_id' ` +
      `from public.saas_payments p where p.provider_payment_id = '${payment}'`,
  );
  expect(psql(`select count(*) from ops.jobs where kind = 'billing.refund' and dedupe_key = 'billing.refund:${refundId}'`)[0]).toBe("1");
  // The job's provider answer, settled (the refund job itself runs in tests/billing/refund-webhooks-db.spec.ts).
  psql(`delete from ops.jobs where dedupe_key = 'billing.refund:${refundId}'`);
  psql(
    `select billing_internal.settle_refund(jsonb_build_object('id', 'rfnd_E2e${tag}', 'payment_id', '${payment}', 'amount', 50000, ` +
      `'status', 'processed', 'receipt', r.idempotency_key), now()) from billing_internal.saas_refunds r where r.id = '${refundId}'`,
  );
  const [note] = psql(
    `select number || '|' || taxable_paise || '|' || cgst_paise || '|' || sgst_paise || '|' || total_paise from public.saas_invoices ` +
      `where tenant_id = '${owner.tenantId}' and doc_type = 'credit_note'`,
  );
  expect(note).toMatch(/^CQ\/CN\/\d{4}-\d{2}\/\d{6}\|42373\|3814\|3813\|50000$/);
  expect(psql(`select billing_internal.tenant_access_level('${owner.tenantId}', now()) || '|' || status from public.tenant_subscriptions where tenant_id = '${owner.tenantId}'`)[0]).toBe(before);

  await uiSignIn(page, { email: owner.userEmail, password: seededUserPassword() });
  await page.goto("/settings/plan");
  const row = page.getByTestId("invoice-row").filter({ hasText: "Credit note" });
  await expect(row).toContainText(note!.split("|")[0]!);
  await expect(row).toContainText("₹500");
  // V2-13c 13C-05 (13b-ii FF-17): the refund itself is listed beside the credit note.
  const refund = page.getByTestId("refund-row");
  await expect(refund).toHaveCount(1);
  await expect(refund).toContainText("₹500 · Refunded");
  await expect(refund).toContainText(`Credit note ${note!.split("|")[0]!}`);
  await axeAtWidths(page, "plan & billing with a credit note");

  const href = await row.getByTestId("invoice-pdf").getAttribute("href");
  const pdf = await page.request.get(href!);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("application/pdf");
  expect(pdf.headers()["cache-control"]).toContain("no-store");
  expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");
  // Without the owner's session it is not served.
  const other = await request.get(href!);
  expect(other.status()).not.toBe(200);
});
