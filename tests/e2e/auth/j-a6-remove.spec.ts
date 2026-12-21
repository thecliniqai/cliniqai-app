/**
 * J-A6 (AUTH_REDESIGN journeys; V2-11 11-03, AUTH-05 UI): the owner removes a doctor with a reason from the Team page. The doctor's open tab gets no
 * clinic data on its next action; their sessions are gone (`auth.sessions` empty); the membership is `removed` with one `staff.removed` audit row
 * carrying the reason; after a reload the doctor is no longer listed. The clinic is the test's own. Synthetic data only. 0 retries.
 */
import { expect, test } from "../fixtures";
import { getAdminClient } from "../../helpers/supabase-admin";
import { addMemberToTenant, seededUserPassword } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { guardedContext, uiSignIn } from "../support/password-journeys";
import { ownClinic, settled } from "../registers/support";

test.use({ storageState: { cookies: [], origins: [] } });

test("J-A6: remove a doctor with a reason; their access and sessions end; audited", async ({ page, browser }) => {
  const { owner } = await ownClinic(page, "JA6");
  const doctor = await addMemberToTenant(owner.tenantId, "doctor");
  const admin = getAdminClient();
  const { data: m } = await admin.from("memberships").select("id").eq("tenant_id", owner.tenantId).eq("user_id", doctor.userId).single();
  const membershipId = (m as { id: string }).id;

  const other = await guardedContext(browser);
  try {
    await uiSignIn(other.page, { email: doctor.userEmail, password: seededUserPassword() });

    await page.goto("/settings/team");
    await settled(page, "[data-team-view]");
    const row = page.locator(`[data-member-row="${membershipId}"]`);
    await row.getByRole("button", { name: /^Remove/ }).click();
    const dialog = page.locator("[data-remove-dialog]");
    await dialog.getByLabel(/^Reason/).fill("Synthetic: left the clinic");
    await dialog.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(row).toHaveCount(0);

    const { data: after } = await admin.from("memberships").select("status").eq("id", membershipId).single();
    expect(after).toEqual({ status: "removed" });
    expect(psql(`select count(*) from auth.sessions where user_id = '${doctor.userId}'`)[0]).toBe("0");
    const { data: audit } = await admin.from("audit_logs").select("metadata").eq("action", "staff.removed").eq("entity_id", membershipId);
    expect(audit?.length).toBe(1);
    expect((audit![0] as { metadata: { reason: string } }).metadata.reason).toBe("Synthetic: left the clinic");

    await other.page.goto("/patients");
    await expect(other.page).not.toHaveURL(/\/patients$/, { timeout: 30_000 });
    await expect(other.page.locator("[data-patients-register]")).toHaveCount(0);

    await page.reload();
    await settled(page, "[data-team-view]");
    await expect(page.locator(`[data-member-row="${membershipId}"]`)).toHaveCount(0);
  } finally {
    await other.context.close();
  }
});
