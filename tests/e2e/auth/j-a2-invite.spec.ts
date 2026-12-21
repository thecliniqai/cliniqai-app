/**
 * J-A2 (AUTH_REDESIGN journeys; V2-11 11-03, AUTH-06 UI; 05 R-31): the owner invites a receptionist from the Team page; the jobs runner sends the email
 * (Mailpit); the invitee opens the link in a fresh browser, sets a password on the styled `/join`, signs in and lands on Today as a receptionist of the
 * clinic. Database checked: the invitation consumed, one active receptionist membership. The clinic is the test's own. Synthetic data only. 0 retries.
 */
import { randomBytes } from "node:crypto";
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { guardedContext, uiSignIn } from "../support/password-journeys";
import { ownClinic, settled } from "../registers/support";
import { invitationLink, inviteFromTeam, joinWithPassword } from "../support/team-journey";

test.use({ storageState: { cookies: [], origins: [] } });

test("J-A2: invite from Team, email in Mailpit, set password on /join, sign in to Today", async ({ page, browser, request }) => {
  const { owner } = await ownClinic(page, "JA2");
  await page.goto("/settings/team");
  await settled(page, "[data-team-view]");
  const email = `e2e-ja2-${randomBytes(4).toString("hex")}@example.test`;
  await inviteFromTeam(page, email, "receptionist");
  const link = await invitationLink(request, email);

  const invitee = await guardedContext(browser);
  try {
    const password = `Ja2-${randomBytes(12).toString("base64url")}-9`;
    await joinWithPassword(invitee.page, link, password);
    await expect(invitee.page.locator("[data-install-hint]")).toBeVisible();
    await uiSignIn(invitee.page, { email, password });
    await expect(invitee.page).toHaveURL(/\/today/);

    const admin = getAdminClient();
    const { data: inv } = await admin.from("invitations").select("consumed_at, consumed_by").eq("tenant_id", owner.tenantId).eq("invited_address", email).single();
    expect(inv?.consumed_at).not.toBeNull();
    const { data: m } = await admin.from("memberships").select("role, status").eq("tenant_id", owner.tenantId).eq("user_id", inv!.consumed_by!).single();
    expect(m).toEqual({ role: "receptionist", status: "active" });
  } finally {
    await invitee.context.close();
  }

  // The owner's Team page shows the new member and no pending invitation for the address.
  await page.goto("/settings/team");
  await settled(page, "[data-team-view]");
  await expect(page.locator("[data-member-row]").filter({ hasText: email })).toBeVisible();
  await expect(page.locator("[data-invitation-row]").filter({ hasText: email })).toHaveCount(0);
});
