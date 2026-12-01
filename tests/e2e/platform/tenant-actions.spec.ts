/**
 * V2-13c 13C-02 (SUB-09; SUB §9.3; D-2, D-14; T-13C-01, T-13C-06): the tenant detail's actions, desktop-first. A platform admin
 * (two factors, aal2) opens a synthetic trialing clinic and, each through its dialog with a reason and a before/after preview:
 *   1. extends the trial by 7 days: trial_end moves 7 days in the DB, a `trial.extended` event and a `subscription.extend_trial`
 *      audit row (channel ui, this admin) exist, and the page shows the new date;
 *   2. comps the clinic until a date: comp_until is that IST day's end, a `comp.set` event, the page shows it;
 *   3. grants then revokes an `ai.scribe` override: the row appears, then is gone (DB and page), with both audit rows;
 *   4. "Reconcile now" on a clinic with a provider subscription: one `billing.sync_subscription` job for that subscription;
 *   5. resets the owner's two-step sign-in (typed name): the owner's TOTP factors are gone and a `member.reset_mfa` audit row exists.
 * axe clean on the page. Synthetic data only; 0 retries. The run teardown removes the users, clinics, admin rows and audit rows;
 * afterAll deletes the reconcile job this spec queued.
 */
import { expect, test } from "../fixtures";
import { awaitHydrated } from "../support/hydrated";
import { expectAxeClean } from "../registers/support";
import { seedTenantWithOwner } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { totpCode } from "../../helpers/totp";
import { createPlatformAdmin, signInPlatformAdmin } from "./support";
import type { Locator, Page } from "@playwright/test";

test.use({ storageState: { cookies: [], origins: [] } });

const IST_DATE = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
const providerSubscription = `sub_E2E13C${Date.now()}`;

test.afterAll(() => {
  psql(`delete from ops.jobs where kind = 'billing.sync_subscription' and payload ->> 'subscription_id' = '${providerSubscription}'`);
});

/** Fills an open action dialog (fields, then the reason), submits it and waits for it to close (the action succeeded). */
async function runDialog(
  page: Page,
  dialogAttr: string,
  reason: string | null,
  fill: ((dialog: Locator) => Promise<void>) | undefined,
  submit: string,
): Promise<void> {
  const dialog = page.locator(`[data-${dialogAttr}]`);
  await expect(dialog).toBeVisible();
  if (fill) await fill(dialog);
  if (reason !== null) await dialog.getByLabel(/^Reason/).fill(reason);
  await dialog.getByRole("button", { name: submit, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

test("@golden 13C-02: extend trial, comp, override grant/revoke, reconcile, member MFA reset", async ({ page }) => {
  test.setTimeout(300_000);

  // A trialing clinic with a provider subscription and an owner with one TOTP factor.
  const clinic = await seedTenantWithOwner(`E2E Synthetic Platform Actions ${Date.now()}`);
  const ownerName = "Synthetic Owner Platform";
  psql(`update public.memberships set full_name = '${ownerName}' where tenant_id = '${clinic.tenantId}' and user_id = '${clinic.userId}'`);
  psql(`update public.tenant_subscriptions set provider_subscription_id = '${providerSubscription}' where tenant_id = '${clinic.tenantId}'`);
  const { data: factor, error: enrolError } = await clinic.client.auth.mfa.enroll({ factorType: "totp", friendlyName: "Owner phone" });
  expect(enrolError).toBeNull();
  const { error: verifyError } = await clinic.client.auth.mfa.challengeAndVerify({ factorId: factor!.id, code: totpCode(factor!.totp.secret) });
  expect(verifyError).toBeNull();
  expect(psql(`select count(*) from auth.mfa_factors where user_id = '${clinic.userId}' and status = 'verified'`)).toEqual(["1"]);

  const admin = await createPlatformAdmin();
  await signInPlatformAdmin(page, admin);
  await page.locator(`[data-tenant-row="${clinic.tenantId}"]`).getByRole("link").click();
  await page.waitForURL((url) => url.pathname === `/platform/tenants/${clinic.tenantId}`);
  await awaitHydrated(page, `[data-platform-tenant="${clinic.tenantId}"]`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(clinic.tenantName);
  await expectAxeClean(page, "tenant detail");
  expect(
    psql(`select count(*) > 0 from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'tenant.detail' and target_tenant_id = '${clinic.tenantId}'`),
  ).toEqual(["t"]);

  await test.step("extend the trial by 7 days", async () => {
    const before = Number(psql(`select extract(epoch from trial_end) from public.tenant_subscriptions where tenant_id = '${clinic.tenantId}'`)[0]);
    const after = new Date((before + 7 * 86_400) * 1000);
    await page.getByRole("button", { name: "Extend trial" }).click();
    const dialog = page.locator("[data-extend-trial-dialog]");
    await expect(dialog.locator("[data-action-preview]")).toHaveText(
      `Trial ends ${IST_DATE.format(new Date(before * 1000))} → ${IST_DATE.format(after)}`,
    );
    await runDialog(page, "extend-trial-dialog", "Synthetic: onboarding call ran long", undefined, "Extend trial");
    expect(Number(psql(`select extract(epoch from trial_end) from public.tenant_subscriptions where tenant_id = '${clinic.tenantId}'`)[0])).toBeCloseTo(
      before + 7 * 86_400,
      3,
    );
    expect(psql(`select count(*) from public.subscription_events where tenant_id = '${clinic.tenantId}' and type = 'trial.extended' and actor_type = 'platform_admin'`)).toEqual(["1"]);
    expect(
      psql(
        `select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'subscription.extend_trial' and channel = 'ui' and target_tenant_id = '${clinic.tenantId}' and payload ->> 'reason' = 'Synthetic: onboarding call ran long'`,
      ),
    ).toEqual(["1"]);
    await expect(page.locator("[data-sub-trial]")).toContainText(IST_DATE.format(after));
    await expect(page.locator('[data-tenant-events] [data-event-type="trial.extended"]')).toHaveCount(1);
  });

  await test.step("comp the clinic until a date", async () => {
    const ymd = psql(`select to_char((now() at time zone 'Asia/Kolkata')::date + 60, 'YYYY-MM-DD')`)[0]!;
    await page.getByRole("button", { name: "Comp until" }).click();
    await runDialog(page, "comp-dialog", "Synthetic: pilot clinic", async (dialog) => {
      await dialog.getByLabel(/^Comp until \(date\)/).fill(ymd);
    }, "Save comp");
    expect(
      psql(`select to_char(comp_until at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI:SS') from public.tenant_subscriptions where tenant_id = '${clinic.tenantId}'`),
    ).toEqual([`${ymd} 23:59:59`]);
    expect(psql(`select count(*) from public.subscription_events where tenant_id = '${clinic.tenantId}' and type = 'comp.set'`)).toEqual(["1"]);
    expect(psql(`select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'subscription.set_comp' and channel = 'ui'`)).toEqual(["1"]);
    const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
    await expect(page.locator("[data-sub-comp]")).toContainText(IST_DATE.format(new Date(Date.UTC(y, m - 1, d, 12))));
  });

  await test.step("grant then revoke an override", async () => {
    await page.getByRole("button", { name: "Grant override" }).click();
    await runDialog(page, "grant-override-dialog", "Synthetic: scribe pilot", async (dialog) => {
      await dialog.getByLabel(/^Entitlement/).selectOption("ai.scribe");
      await expect(dialog.locator("[data-action-preview]")).toHaveText("ai.scribe: plan default → On");
    }, "Grant override");
    const row = page.locator('[data-override-row="ai.scribe"]');
    await expect(row).toBeVisible();
    expect(psql(`select enabled from public.tenant_entitlement_overrides where tenant_id = '${clinic.tenantId}' and key = 'ai.scribe'`)).toEqual(["t"]);

    await row.getByRole("button", { name: "Revoke override ai.scribe" }).click();
    await runDialog(page, "revoke-override-dialog", "Synthetic: pilot ended", undefined, "Revoke override");
    await expect(row).toHaveCount(0);
    expect(psql(`select count(*) from public.tenant_entitlement_overrides where tenant_id = '${clinic.tenantId}'`)).toEqual(["0"]);
    expect(
      psql(
        `select string_agg(action, ',' order by occurred_at) from public.platform_audit_log where actor_id = '${admin.userId}' and action like 'entitlement.%' and target_tenant_id = '${clinic.tenantId}'`,
      ),
    ).toEqual(["entitlement.grant_override,entitlement.revoke_override"]);
  });

  await test.step("reconcile now", async () => {
    await page.getByRole("button", { name: "Reconcile now" }).click();
    await runDialog(page, "reconcile-dialog", "Synthetic: owner reports a stale status", undefined, "Queue reconcile");
    expect(
      psql(`select count(*) from ops.jobs where kind = 'billing.sync_subscription' and payload ->> 'subscription_id' = '${providerSubscription}'`),
    ).toEqual(["1"]);
    expect(psql(`select count(*) from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'subscription.request_reconcile'`)).toEqual(["1"]);
  });

  await test.step("reset the owner's two-step sign-in", async () => {
    const row = page.locator(`[data-member-row="${clinic.userId}"]`);
    await row.getByRole("button", { name: `Reset two-step sign-in for ${ownerName}` }).click();
    const dialog = page.locator("[data-reset-mfa-dialog]");
    const submit = dialog.getByRole("button", { name: "Reset two-step sign-in" });
    await dialog.getByLabel(/^Reason/).fill("Synthetic: lost phone, identity checked by call-back");
    await expect(submit).toBeDisabled();
    await runDialog(page, "reset-mfa-dialog", null, async (d) => {
      await d.getByLabel(/^Type the member's name/).fill(ownerName);
    }, "Reset two-step sign-in");
    expect(psql(`select count(*) from auth.mfa_factors where user_id = '${clinic.userId}'`)).toEqual(["0"]);
    expect(
      psql(
        `select payload ->> 'factors' from public.platform_audit_log where actor_id = '${admin.userId}' and action = 'member.reset_mfa' and target_tenant_id = '${clinic.tenantId}'`,
      ),
    ).toEqual(["1"]);
  });

  await expectAxeClean(page, "tenant detail after actions");
});
