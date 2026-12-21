/**
 * V2-13c 13C-04 (SUB-07; SUB §9.3 lifecycle queue; D-9, D-11): in the browser.
 *   1. the owner of a clinic asks to delete it (T12) on /settings/plan: typed clinic name, re-authentication (stale device), access ends
 *      (locked page), the request shows the cooling-off date;
 *   2. a platform admin opens /platform/lifecycle: an archived clinic past its horizon is listed; Dry run → the batch with its counts;
 *      the approval needs `PURGE 1 CLINICS` and a reason (an override reason, since the clinic has no notices) → approved; the
 *      purge step runs here through `tenant_lifecycle_system('purge')` after the backup is marked reported (the job handler, its fake
 *      backup reporter and the notice are proven in tests/lifecycle/tenant-purge-db.spec.ts); the certificate is listed. The UI dry run takes
 *      every clinic due in the shared database; the spec only asserts its own clinic and removes the batch's rows after.
 * Synthetic data only. 0 retries. The lifecycle rules are made live for the spec and reset after it.
 */
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { completePasswordReauth, staleDevice } from "../support/reauth";
import { expectAxeClean } from "../registers/support";
import { psql } from "../../helpers/sql";
import { seededUserPassword, seedTenantWithOwner } from "../../helpers/tenants";
import { createPlatformAdmin, signInPlatformAdmin } from "./support";

test.use({ storageState: { cookies: [], origins: [] } });

const purgedTenants: string[] = [];
test.afterAll(() => {
  psql(`update private.retention_rules set mode = 'dry_run', approved_run_id = null, approved_by = null, approved_at = null, approval_note = null
        where key in ('tenant_archive', 'tenant_purge')`);
  for (const t of purgedTenants) {
    psql(`delete from public.deletion_certificates where tenant_id = '${t}'`);
    psql(`delete from ops.backup_requests where batch_id in (select id from public.purge_batches where '${t}' = any (tenants))`);
    psql(`delete from public.purge_batches where '${t}' = any (tenants)`);
    psql(`delete from ops.storage_deletions where tenant_id = '${t}'`);
  }
  psql(`delete from ops.jobs where kind = 'tenant.lifecycle' and dedupe_key like 'tenant.lifecycle:manual:%' and status <> 'running'`);
});

test("@golden 13C-04: owner deletion request; admin dry run, typed approval, purge, certificate", async ({ page, browser }) => {
  test.setTimeout(300_000);

  // 1. T12 on a stale device: the re-auth dialog, then the request.
  const owner = await seedTenantWithOwner(`E2E Synthetic Delete Me ${Date.now()}`);
  const device = await staleDevice(browser, { email: owner.userEmail, password: seededUserPassword() });
  try {
    await device.page.goto("/settings/plan");
    await awaitHydrated(device.page, "[data-delete-clinic]");
    const form = device.page.locator("form[data-delete-clinic]");
    await form.getByLabel("Type the clinic name to confirm").fill(owner.tenantName);
    await form.getByRole("button", { name: "Delete clinic" }).click();
    await completePasswordReauth(device.page, seededUserPassword());
    // Access ends at once: the app itself reloads into the locked page (CI 50475218005, iphone-15 "page.goto: WebKit encountered an
    // internal error": the app's own navigation never ran and the spec's goto, fired on the database poll, raced the app's in-flight
    // refresh fetch). Wait for the app's navigation to land, then prove a fresh load of /settings/plan is redirected by the server too.
    await device.page.waitForURL((url) => url.pathname === "/billing/locked");
    await expect(device.page.locator('[data-delete-clinic="requested"]')).toBeVisible();
    expect(psql(`select count(*) from public.tenant_deletion_requests where tenant_id = '${owner.tenantId}'`)).toEqual(["1"]);
    expect(psql(`select status || ':' || (purge_at > now() + interval '6 days')::text from public.tenant_subscriptions where tenant_id = '${owner.tenantId}'`)).toEqual([
      "expired:true",
    ]);
    await device.page.goto("/settings/plan");
    await device.page.waitForURL((url) => url.pathname === "/billing/locked");
    await expect(device.page.locator('[data-delete-clinic="requested"]')).toBeVisible();
  } finally {
    await device.context.close();
  }

  // 2. A clinic archived past its horizon (no notices, no export: an override is needed).
  const clinic = await seedTenantWithOwner(`E2E Synthetic Purge Me ${Date.now()}`);
  purgedTenants.push(clinic.tenantId);
  psql(`update public.tenant_subscriptions set status = 'archived', expired_at = now() - interval '181 days', archived_at = now() - interval '150 days',
        access_ends_at = now() - interval '181 days', archive_at = now() - interval '151 days', purge_at = now() - interval '1 day'
        where tenant_id = '${clinic.tenantId}'`);
  const admin = await createPlatformAdmin();
  psql(`update private.retention_rules set mode = 'live', approved_run_id = gen_random_uuid(), approved_by = '${admin.userId}', approved_at = now(),
        approval_note = 'e2e' where key in ('tenant_archive', 'tenant_purge')`);
  await signInPlatformAdmin(page, admin);
  await page.goto("/platform/lifecycle");
  await awaitHydrated(page, "[data-lifecycle-controls]");
  await expect(page.locator(`[data-purge-row="${clinic.tenantId}"]`)).toBeVisible();
  await expectAxeClean(page, "lifecycle queue");

  // The dry run is limited to the eligible clinics; this spec's own clinic is among them.
  await page.getByRole("button", { name: "Dry run purge" }).click();
  const batch = page.locator("[data-batch]").filter({ hasText: clinic.tenantName }).first();
  await expect(batch.locator("[data-batch-status]")).toHaveText("dry_run");
  const batchId = (await batch.getAttribute("data-batch"))!;
  const tenants = Number(psql(`select cardinality(tenants) from public.purge_batches where id = '${batchId}'`)[0]);
  for (const t of psql(`select unnest(tenants)::text from public.purge_batches where id = '${batchId}'`)) if (!purgedTenants.includes(t)) purgedTenants.push(t);
  const form = page.locator(`[data-approve-batch="${batchId}"]`);
  await form.getByLabel("Confirmation").fill("PURGE 99 CLINICS");
  await expect(form.getByRole("button", { name: "Approve purge" })).toBeDisabled();
  await form.getByLabel("Confirmation").fill(`PURGE ${tenants} CLINICS`);
  await form.getByLabel("Reason", { exact: true }).fill("E2E synthetic purge reviewed");
  await form.getByLabel("Override reason (notices or export missing)").fill("Synthetic clinic without notices");
  await form.getByRole("button", { name: "Approve purge" }).click();
  await expect(batch.locator("[data-batch-status]")).toHaveText("approved");
  expect(psql(`select count(*) from public.platform_audit_log where action = 'lifecycle.purge_approved' and actor_id = '${admin.userId}' and channel = 'ui'`)).toEqual(["1"]);

  // The job: backup reported by the fake reporter, then the purge (run until the batch is done).
  await page.getByRole("button", { name: "Run lifecycle now" }).click();
  await expect(page.getByText("Lifecycle job queued.")).toBeVisible();
  psql(`update ops.backup_requests set status = 'ok', reported_at = now() where batch_id = '${batchId}' and status = 'pending'`);
  await expect
    .poll(
      () => {
        psql(`select public.tenant_lifecycle_system('purge', now(), 500)`);
        return psql(`select status from public.purge_batches where id = '${batchId}'`)[0];
      },
      { timeout: 60_000 },
    )
    .toBe("done");
  await page.reload();
  await expect(page.locator(`[data-certificate="${clinic.tenantId}"]`)).toBeVisible();
  expect(psql(`select (purged_at is not null)::text from public.tenants where id = '${clinic.tenantId}'`)).toEqual(["true"]);
});
