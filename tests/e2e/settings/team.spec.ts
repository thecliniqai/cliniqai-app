/**
 * The Team settings page (V2-11 11-03; AUTH-05 UI, AUTH-06 UI; D-6, D-7, D-15), each test on a clinic of its own (owner signed in):
 *   - suspend / reactivate across two contexts: the receptionist's open tab gets no data on its next action (sessions ended, D-6) and lands outside the
 *     clinic; after Reactivate they sign in again and work;
 *   - invitations: the expiry is shown, Resend sends a new link (the old one is dead), Revoke removes it (database checked);
 *   - owner transfer with step down: roles in the database, the former owner no longer sees "Make owner";
 *   - D-11 (11-07b): from a device whose password is older than 10 minutes, an admin invitation, its resend, and suspending / reactivating an admin
 *     each open the re-auth dialog first (nothing written before), then go through with the password;
 *   - the old settings addresses answer 308 to the IA ones (D-15);
 *   - axe (0 serious/critical) on every settings page at 360, 820 and 1280 px (desktop Chromium).
 * Synthetic data only. 0 retries.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { addMemberToTenant, seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { guardedContext, uiSignIn } from "../support/password-journeys";
import { expectAxeClean, ownClinic, settled, WIDTHS } from "../registers/support";
import { invitationLink, inviteFromTeam } from "../support/team-journey";
import { ageDevice, completePasswordReauth, staleDevice } from "../support/reauth";

test.use({ storageState: { cookies: [], origins: [] } });

async function openTeam(page: Page): Promise<void> {
  await page.goto("/settings/team");
  await settled(page, "[data-team-view]");
}

async function membershipOf(tenantId: string, userId: string): Promise<{ id: string; status: string; role: string }> {
  const { data } = await getAdminClient().from("memberships").select("id, status, role").eq("tenant_id", tenantId).eq("user_id", userId).single().throwOnError();
  return data as { id: string; status: string; role: string };
}

test("suspend ends the receptionist's access on their next action; reactivate restores it", async ({ page, browser }) => {
  const { owner } = await ownClinic(page, "TeamSuspend");
  const recep = await addMemberToTenant(owner.tenantId, "receptionist");
  const member = await membershipOf(owner.tenantId, recep.userId);

  const other = await guardedContext(browser);
  try {
    await uiSignIn(other.page, { email: recep.userEmail, password: seededUserPassword() });
    await other.page.goto("/patients");
    await expect(other.page.locator("[data-patients-register]")).toBeVisible();

    await openTeam(page);
    const row = page.locator(`[data-member-row="${member.id}"]`);
    await row.getByRole("button", { name: /^Suspend/ }).click();
    await page.locator("[data-status-dialog]").getByRole("button", { name: "Suspend", exact: true }).click();
    await expect(row).toHaveAttribute("data-member-status", "suspended");
    await expect(row.getByText("Suspended", { exact: true })).toBeVisible();
    expect((await membershipOf(owner.tenantId, recep.userId)).status).toBe("suspended");
    expect(psql(`select count(*) from auth.sessions where user_id = '${recep.userId}'`)[0]).toBe("0");

    // The receptionist's next action: no clinic data, and the tab leaves the clinic.
    await other.page.goto("/patients");
    await expect(other.page).not.toHaveURL(/\/patients$/, { timeout: 30_000 });
    await expect(other.page.locator("[data-patients-register]")).toHaveCount(0);

    // A reload keeps the status (the answer was applied, and the database agrees).
    await openTeam(page);
    await expect(row).toHaveAttribute("data-member-status", "suspended");
    await row.getByRole("button", { name: /^Reactivate/ }).click();
    await page.locator("[data-status-dialog]").getByRole("button", { name: "Reactivate", exact: true }).click();
    await expect(row).toHaveAttribute("data-member-status", "active");
    expect((await membershipOf(owner.tenantId, recep.userId)).status).toBe("active");

    await other.context.clearCookies();
    await uiSignIn(other.page, { email: recep.userEmail, password: seededUserPassword() });
    await other.page.goto("/patients");
    await expect(other.page.locator("[data-patients-register]")).toBeVisible();
  } finally {
    await other.context.close();
  }
});

test("an invitation shows its expiry; Resend sends a new link (the old one is dead); Revoke removes it", async ({ page, request }) => {
  await ownClinic(page, "TeamInvites");
  await openTeam(page);
  const email = `e2e-team-invite-${Date.now()}@example.test`;
  await inviteFromTeam(page, email, "nurse");
  const row = page.locator("[data-invitation-row]").filter({ hasText: email });
  await expect(row.locator("[data-invitation-expiry]")).toHaveText(/^Expires /);

  const first = await invitationLink(request, email);
  await row.getByRole("button", { name: /^Resend/ }).click();
  await expect(page.getByText(`A new invitation link was sent to ${email}. The previous link no longer works.`)).toBeVisible();
  const second = await invitationLink(request, email, 1);
  expect(second).not.toBe(first);
  await page.goto(first);
  await expect(page.getByLabel("New password")).toHaveCount(0);

  await openTeam(page);
  await row.getByRole("button", { name: /^Revoke/ }).click();
  await expect(row).toHaveCount(0);
  const { data } = await getAdminClient().from("invitations").select("revoked_at").eq("invited_address", email).order("created_at", { ascending: false }).limit(1).single();
  expect((data as { revoked_at: string | null }).revoked_at).not.toBeNull();
  await page.goto(second);
  await expect(page.getByLabel("New password")).toHaveCount(0);
});

test("the owner makes an admin owner and steps down; the roles follow in the database and on screen", async ({ page }) => {
  const { owner } = await ownClinic(page, "TeamTransfer");
  const admin = await addMemberToTenant(owner.tenantId, "admin");
  const target = await membershipOf(owner.tenantId, admin.userId);
  await openTeam(page);
  const row = page.locator(`[data-member-row="${target.id}"]`);
  await row.getByRole("button", { name: /^Make owner/ }).click();
  const dialog = page.locator("[data-transfer-dialog]");
  await dialog.getByText("Step down to admin after the transfer").click();
  await dialog.getByRole("button", { name: "Make owner" }).click();
  await expect(page.getByText("Ownership transferred. You are now an admin.")).toBeVisible();
  expect((await membershipOf(owner.tenantId, admin.userId)).role).toBe("owner");
  expect((await membershipOf(owner.tenantId, owner.userId)).role).toBe("admin");
  // As an admin, the former owner manages neither the new owner nor ownership.
  await expect(row.getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Make owner/ })).toHaveCount(0);
});

test("D-11 (11-07b): an admin invitation, its resend, and suspending / reactivating an admin each ask for the password first", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const { owner } = await ownClinic(page, "TeamReauth");
  const admin = await addMemberToTenant(owner.tenantId, "admin");
  const member = await membershipOf(owner.tenantId, admin.userId);
  const email = `e2e-team-admin-${Date.now()}@example.test`;
  const invitations = () => psql(`select count(*) || ':' || coalesce(max(token_version), 0) from public.invitations where tenant_id = '${owner.tenantId}' and invited_address = '${email}' and revoked_at is null`)[0];
  const reauth = (p: Page) => p.locator("[data-reauth-dialog]");
  const device = await staleDevice(browser, { email: owner.userEmail, password: seededUserPassword() });
  const d = device.page;
  try {
    // Invite an admin: the dialog first, nothing written; then the invitation.
    await openTeam(d);
    await d.getByRole("button", { name: "Invite staff" }).click();
    const sheet = d.locator("[data-invite-sheet]");
    await sheet.getByLabel(/^Email/).fill(email);
    await sheet.getByLabel(/^Role/).selectOption("admin");
    await sheet.getByRole("button", { name: "Send invitation" }).click();
    await expect(reauth(d)).toBeVisible({ timeout: 20_000 });
    expect(invitations()).toBe("0:0");
    await completePasswordReauth(d, seededUserPassword());
    await expect(d.getByText(`Invitation created for ${email}.`)).toBeVisible();
    expect(invitations()).toBe("1:1");

    // Resend it from a stale session again.
    await ageDevice(device.context, 11);
    await openTeam(d);
    await d.locator("[data-invitation-row]").filter({ hasText: email }).getByRole("button", { name: /^Resend/ }).click();
    await expect(reauth(d)).toBeVisible({ timeout: 20_000 });
    expect(invitations()).toBe("1:1");
    await completePasswordReauth(d, seededUserPassword());
    await expect(d.getByText(`A new invitation link was sent to ${email}. The previous link no longer works.`)).toBeVisible();
    expect(invitations()).toBe("1:2");

    // Suspend the admin, then reactivate: each from a stale session.
    for (const [action, status] of [["Suspend", "suspended"], ["Reactivate", "active"]] as const) {
      await ageDevice(device.context, 11);
      await openTeam(d);
      const row = d.locator(`[data-member-row="${member.id}"]`);
      await row.getByRole("button", { name: new RegExp(`^${action}`) }).click();
      await d.locator("[data-status-dialog]").getByRole("button", { name: action, exact: true }).click();
      await expect(reauth(d)).toBeVisible({ timeout: 20_000 });
      expect((await membershipOf(owner.tenantId, admin.userId)).status).toBe(status === "suspended" ? "active" : "suspended");
      await completePasswordReauth(d, seededUserPassword());
      await expect(row).toHaveAttribute("data-member-status", status);
      expect((await membershipOf(owner.tenantId, admin.userId)).status).toBe(status);
    }
  } finally {
    await device.context.close();
  }
});

test("the old settings addresses answer 308 to the IA ones", async ({ request }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "server redirects are device-independent");
  for (const [from, to] of [
    ["/staff", "/settings/team"],
    ["/settings/billing", "/settings/plan"],
    ["/settings/developer", "/settings/integrations"],
  ] as const) {
    const res = await request.get(from, { maxRedirects: 0 });
    expect(res.status(), from).toBe(308);
    expect(new URL(res.headers()["location"]!, "http://x").pathname, from).toBe(to);
  }
});

test("every settings page has no serious or critical axe violation at 360, 820 and 1280 px", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chrome", "axe runs on desktop Chromium");
  test.setTimeout(120_000);
  await ownClinic(page, "TeamAxe");
  for (const [path, root] of [
    ["/settings/clinic", "#main"],
    ["/settings/team", "[data-team-view]"],
    ["/settings/schedules", "#main"],
    ["/settings/plan", "#main"],
    ["/settings/integrations", "#main"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole("navigation", { name: "Settings" })).toBeVisible();
    if (root !== "#main") await settled(page, root);
    await page.waitForLoadState("networkidle");
    for (const size of WIDTHS) {
      await page.setViewportSize(size);
      await expectAxeClean(page, `${path} at ${size.width}`);
    }
  }
});
