/**
 * CLQ-19: more than one role per staff member (PO decisions 2026-12-11), each test on a clinic of its own. Synthetic data only. 0 retries.
 *
 * Covered:
 *   - the invite sheet: roles as checkboxes, at least one (an alert, focus on the group, nothing written), owner never offered, Admin only for an
 *     owner; axe on the sheet;
 *   - the role editor: never on an owner's row (ownership moves only with Make owner), no Owner checkbox, an empty set refused; axe on the dialog;
 *   - Today: a mode chosen with the switch is remembered on this device (D2), so a plain /today opens in it.
 *
 * The journeys through the server actions (`inviteStaff(roles[])`, `setMemberRoles`, `roles` on the session and the Team page), on since the
 * CLQ-19 integration (LANE_B_INTEGRATED):
 *   - J-MR1: the owner invites one address as Receptionist + Nurse (both badges on the pending row), the invitee joins through the Mailpit link,
 *     lands on Today at the front desk with Add walk-in, switches to Triage and records vitals, and a plain /today keeps Triage after a reload;
 *   - J-MR2: an admin adds Nurse to a receptionist (badges, database roles, audit row); the admin cannot remove their own Admin role as the last
 *     admin (LAST_ADMIN, nothing written);
 *   - STALE_ROLES: roles changed on another device meanwhile: the editor says so, shows the current set, and the next save goes through;
 *   - D6: removing Doctor from someone with an upcoming booking warns before saving and names the count after.
 */
import AxeBuilder from "@axe-core/playwright";
import { randomBytes } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { addMemberToTenant, seededUserPassword, seedTenantWithOwner, type SeededTenant } from "../../helpers/tenants";
import { psql } from "../../helpers/sql";
import { clearPassword, guardedContext, uiSignIn } from "../support/password-journeys";
import { ownClinic, settled, WIDTHS } from "../registers/support";
import { invitationLink, inviteFromTeam, joinWithPassword } from "../support/team-journey";
import { istDate, istInstant, seedPatient, seedQueueToken, seedVisit, testTag } from "../support/m0-data";
import { filterToday, openToday, rowOf, showLane } from "../support/today-page";

// CLQ-19: the server lane is integrated (v2/clq-19); every journey runs.
const LANE_B_INTEGRATED = true;
const NEEDS_LANE_B = "CLQ-19: needs the server lane (inviteStaff roles[], setMemberRoles, roles on the session); runs after integration";

test.use({ storageState: { cookies: [], origins: [] } });

const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

async function axeBlocking(page: Page, include: string): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(TAGS).include(include).analyze();
  return result.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`);
}

async function openTeam(page: Page): Promise<void> {
  await page.goto("/settings/team");
  await settled(page, "[data-team-view]");
}

function membershipId(tenantId: string, userId: string): string {
  return psql(`select id from public.memberships where tenant_id = '${tenantId}' and user_id = '${userId}'`)[0]!;
}

function rolesInDb(id: string): string {
  return psql(`select array_to_string(roles, ',') from public.memberships where id = '${id}'`)[0]!;
}

/** Gives a seeded member a role set directly in the local database (fixture only; the sync trigger derives `role`). */
function setRolesInDb(id: string, roles: string[]): void {
  psql(`update public.memberships set roles = array[${roles.map((r) => `'${r}'`).join(",")}]::text[] where id = '${id}'`);
}

const rolesGroup = (scope: Locator) => scope.getByRole("group", { name: /^Roles/ });
const roleBox = (scope: Locator, name: string) => rolesGroup(scope).getByRole("checkbox", { name, exact: true });

/** The editor also edits the name (required, at least 2 characters); seeded members have none, so one is given. */
async function nameIfEmpty(dialog: Locator): Promise<void> {
  const name = dialog.locator("#role-name");
  if ((await name.inputValue()).trim().length < 2) await name.fill("Synthetic Staff");
}

test("invite sheet: roles are checkboxes, at least one is required, owner is never offered and Admin only to an owner", async ({ page, browser }) => {
  const { owner } = await ownClinic(page, "MultiRoleInvite");
  await openTeam(page);
  await page.getByRole("button", { name: "Invite staff" }).click();
  const sheet = page.locator("[data-invite-sheet]");
  await expect(sheet).toBeVisible();
  const group = rolesGroup(sheet);
  await expect(group.getByRole("checkbox")).toHaveCount(4);
  for (const name of ["Admin", "Doctor", "Nurse", "Receptionist"]) await expect(roleBox(sheet, name)).not.toBeChecked();
  await expect(group.getByRole("checkbox", { name: "Owner" })).toHaveCount(0);
  expect(await axeBlocking(page, "[data-invite-sheet]")).toEqual([]);

  // None chosen: an alert tied to the group, focus moves to the first box, nothing is written.
  const email = `e2e-mr-none-${randomBytes(4).toString("hex")}@example.test`;
  await sheet.getByLabel(/^Email/).fill(email);
  await sheet.getByRole("button", { name: "Send invitation" }).click();
  await expect(sheet.getByRole("alert").filter({ hasText: "Choose at least one role." })).toBeVisible();
  await expect(roleBox(sheet, "Admin")).toBeFocused();
  expect(psql(`select count(*) from public.invitations where tenant_id = '${owner.tenantId}' and invited_address = '${email}'`)[0]).toBe("0");
  expect(await axeBlocking(page, "[data-invite-sheet]")).toEqual([]);
  // Choosing a role clears the error.
  await roleBox(sheet, "Nurse").check();
  await expect(sheet.getByRole("alert").filter({ hasText: "Choose at least one role." })).toHaveCount(0);

  // An admin may invite, but not an admin (the owner-only invitation rule, unchanged by CLQ-19).
  const admin = await addMemberToTenant(owner.tenantId, "admin");
  const other = await guardedContext(browser);
  try {
    await uiSignIn(other.page, { email: admin.userEmail, password: seededUserPassword() });
    await openTeam(other.page);
    await other.page.getByRole("button", { name: "Invite staff" }).click();
    const adminSheet = other.page.locator("[data-invite-sheet]");
    await expect(rolesGroup(adminSheet).getByRole("checkbox")).toHaveCount(3);
    await expect(rolesGroup(adminSheet).getByRole("checkbox", { name: "Admin" })).toHaveCount(0);
  } finally {
    await other.context.close();
  }
});

test("role editor: never on the owner's row, no Owner checkbox, an empty set is refused; axe at 360, 820 and 1280", async ({ page }) => {
  const { owner } = await ownClinic(page, "MultiRoleEditor");
  const recep = await addMemberToTenant(owner.tenantId, "receptionist");
  const id = membershipId(owner.tenantId, recep.userId);
  await openTeam(page);

  const ownerRow = page.locator(`[data-member-row="${membershipId(owner.tenantId, owner.userId)}"]`);
  await expect(ownerRow.getByRole("button", { name: /^Change roles/ })).toHaveCount(0);
  await expect(ownerRow.getByRole("list", { name: /^Roles of/ }).getByRole("listitem")).toHaveText(["Owner"]);

  const row = page.locator(`[data-member-row="${id}"]`);
  await expect(row.getByRole("list", { name: /^Roles of/ }).getByRole("listitem")).toHaveText(["Receptionist"]);
  await row.getByRole("button", { name: /^Change roles/ }).click();
  const dialog = page.locator("[data-role-dialog]");
  await expect(dialog.getByRole("heading", { name: "Change roles" })).toBeVisible();
  await expect(rolesGroup(dialog).getByRole("checkbox")).toHaveCount(4);
  await expect(rolesGroup(dialog).getByRole("checkbox", { name: "Owner" })).toHaveCount(0);
  await expect(roleBox(dialog, "Receptionist")).toBeChecked();

  for (const size of WIDTHS) {
    await page.setViewportSize(size);
    expect(await axeBlocking(page, "[data-role-dialog]"), `role dialog at ${size.width}px`).toEqual([]);
    const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, `no sideways scroll in the dialog at ${size.width}px`).toBeLessThanOrEqual(1);
  }

  await nameIfEmpty(dialog);
  await roleBox(dialog, "Receptionist").uncheck();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert").filter({ hasText: "Choose at least one role." })).toBeVisible();
  await expect(roleBox(dialog, "Admin")).toBeFocused();
  expect(rolesInDb(id)).toBe("receptionist");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
});

test("Today: the mode chosen with the switch is remembered on this device (D2)", async ({ page }) => {
  await ownClinic(page, "MultiRoleMode");
  await openToday(page);
  const modes = page.getByRole("radiogroup", { name: "Today mode" });
  await expect(modes.getByRole("radio", { name: "Front desk" })).toBeChecked();
  await modes.getByRole("radio", { name: "My queue" }).click();
  await expect(page).toHaveURL(/mode=doctor/);
  // A plain /today, after a reload too, opens in the remembered mode.
  await openToday(page);
  await expect(page.getByRole("radiogroup", { name: "Today mode" }).getByRole("radio", { name: "My queue" })).toBeChecked();
  await page.reload();
  await expect(page.getByRole("radiogroup", { name: "Today mode" }).getByRole("radio", { name: "My queue" })).toBeChecked();
  // ?mode= wins for that visit only; the remembered mode changes only when chosen with the switch.
  await openToday(page, "/today?mode=front");
  await expect(page.getByRole("radiogroup", { name: "Today mode" }).getByRole("radio", { name: "Front desk" })).toBeChecked();
  await openToday(page);
  await expect(page.getByRole("radiogroup", { name: "Today mode" }).getByRole("radio", { name: "My queue" })).toBeChecked();
  await page.getByRole("radiogroup", { name: "Today mode" }).getByRole("radio", { name: "Front desk" }).click();
  await expect(page).toHaveURL(/mode=front/);
  await openToday(page);
  await expect(page.getByRole("radiogroup", { name: "Today mode" }).getByRole("radio", { name: "Front desk" })).toBeChecked();
});

test.describe("after integration with the server lane", () => {
  test.skip(!LANE_B_INTEGRATED, NEEDS_LANE_B);

  test("J-MR1: invited as Receptionist + Nurse, the new member works the front desk and triage from one Today", async ({ page, browser, request }) => {
    test.setTimeout(180_000);
    const { owner } = await ownClinic(page, "MultiRoleJoin");
    const doctor = await addMemberToTenant(owner.tenantId, "doctor");
    await openTeam(page);
    const email = `e2e-mr-join-${randomBytes(4).toString("hex")}@example.test`;
    await inviteFromTeam(page, email, ["receptionist", "nurse"]);
    const pending = page.locator("[data-invitation-row]").filter({ hasText: email });
    await expect(pending.getByRole("list", { name: /^Roles offered/ }).getByRole("listitem")).toHaveText(["Nurse", "Receptionist"]);
    const link = await invitationLink(request, email);

    // A patient waiting today with the clinic's doctor.
    const name = `E2E Synthetic MultiRole ${testTag()}`;
    const patient = await seedPatient(owner.tenantId, owner.userId, name);
    const visitId = await seedVisit({ tenantId: owner.tenantId, patientId: patient.id, doctorId: doctor.userId, createdBy: owner.userId, status: "waiting" });
    await seedQueueToken(owner.tenantId, visitId);

    const invitee = await guardedContext(browser);
    try {
      const password = clearPassword();
      await joinWithPassword(invitee.page, link, password);
      await uiSignIn(invitee.page, { email, password });
      const p = invitee.page;
      await expect(p).toHaveURL(/\/today/);
      const modes = p.getByRole("radiogroup", { name: "Today mode" });
      await expect(modes.getByRole("radio")).toHaveText(["Front desk", "Triage"]);
      await expect(modes.getByRole("radio", { name: "Front desk" })).toBeChecked();
      await expect(p.locator("#main").getByRole("link", { name: "Add walk-in" }).filter({ visible: true }).first()).toBeVisible();
      await expect(p.locator("[data-shell-role]")).toHaveText("Nurse and Receptionist");

      await modes.getByRole("radio", { name: "Triage" }).click();
      await expect(p).toHaveURL(/mode=triage/);
      await filterToday(p, name);
      await showLane(p, "Waiting");
      await expect(rowOf(p, name).getByRole("button", { name: `Record vitals for ${name}` })).toBeVisible();

      await openToday(p);
      await p.reload();
      await expect(p.getByRole("radiogroup", { name: "Today mode" }).getByRole("radio", { name: "Triage" })).toBeChecked();
    } finally {
      await invitee.context.close();
    }
    const userId = psql(`select consumed_by from public.invitations where tenant_id = '${owner.tenantId}' and invited_address = '${email}'`)[0]!;
    expect(rolesInDb(membershipId(owner.tenantId, userId))).toBe("nurse,receptionist");
  });

  test("J-MR2: an admin adds Nurse to a receptionist; the last admin cannot remove their own Admin role", async ({ page }) => {
    const owner: SeededTenant = await seedTenantWithOwner(`E2E Synthetic MultiRoleAdmin ${testTag()}`);
    const admin = await addMemberToTenant(owner.tenantId, "admin");
    const recep = await addMemberToTenant(owner.tenantId, "receptionist");
    const adminId = membershipId(owner.tenantId, admin.userId);
    const recepId = membershipId(owner.tenantId, recep.userId);
    await uiSignIn(page, { email: admin.userEmail, password: seededUserPassword() });
    await openTeam(page);

    const row = page.locator(`[data-member-row="${recepId}"]`);
    await row.getByRole("button", { name: /^Change roles/ }).click();
    const dialog = page.locator("[data-role-dialog]");
    await nameIfEmpty(dialog);
    await roleBox(dialog, "Nurse").check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row.getByRole("list", { name: /^Roles of/ }).getByRole("listitem")).toHaveText(["Nurse", "Receptionist"]);
    expect(rolesInDb(recepId)).toBe("nurse,receptionist");
    expect(
      psql(`select count(*) from public.audit_logs where tenant_id = '${owner.tenantId}' and action = 'staff.member.roles_changed' and entity_id = '${recepId}'`)[0],
    ).toBe("1");
    // A reload shows what the database holds.
    await openTeam(page);
    await expect(row.getByRole("list", { name: /^Roles of/ }).getByRole("listitem")).toHaveText(["Nurse", "Receptionist"]);

    // The admin's own row: removing Admin as the clinic's last admin is refused, nothing changes.
    const mine = page.locator(`[data-member-row="${adminId}"]`);
    await mine.getByRole("button", { name: /^Change roles/ }).click();
    await nameIfEmpty(dialog);
    await roleBox(dialog, "Doctor").check();
    await roleBox(dialog, "Admin").uncheck();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByRole("alert").filter({ hasText: "You are the clinic's last admin" })).toBeVisible();
    expect(rolesInDb(adminId)).toBe("admin");
    await dialog.getByRole("button", { name: "Cancel" }).click();
  });

  test("STALE_ROLES: roles changed on another device meanwhile; the editor shows the current set and the next save goes through", async ({ page }) => {
    const { owner } = await ownClinic(page, "MultiRoleStale");
    const recep = await addMemberToTenant(owner.tenantId, "receptionist");
    const id = membershipId(owner.tenantId, recep.userId);
    await openTeam(page);
    await page.locator(`[data-member-row="${id}"]`).getByRole("button", { name: /^Change roles/ }).click();
    const dialog = page.locator("[data-role-dialog]");
    await nameIfEmpty(dialog);
    await roleBox(dialog, "Doctor").check();
    setRolesInDb(id, ["receptionist", "nurse"]); // another device, meanwhile
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.getByRole("alert").filter({ hasText: "changed these roles on another device" })).toBeVisible();
    await expect(roleBox(dialog, "Nurse")).toBeChecked();
    await expect(roleBox(dialog, "Receptionist")).toBeChecked();
    await expect(roleBox(dialog, "Doctor")).not.toBeChecked();
    expect(rolesInDb(id)).toBe("nurse,receptionist");
    await roleBox(dialog, "Doctor").check();
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog).toHaveCount(0);
    expect(rolesInDb(id)).toBe("doctor,nurse,receptionist");
  });

  test("D6: removing Doctor from someone with an upcoming booking warns first and names the count after saving", async ({ page }) => {
    const { owner } = await ownClinic(page, "MultiRoleD6");
    const doctor = await addMemberToTenant(owner.tenantId, "doctor");
    const id = membershipId(owner.tenantId, doctor.userId);
    const patient = await seedPatient(owner.tenantId, owner.userId, `E2E Synthetic D6 ${testTag()}`);
    await seedVisit({
      tenantId: owner.tenantId,
      patientId: patient.id,
      doctorId: doctor.userId,
      createdBy: owner.userId,
      status: "booked",
      originType: "scheduled",
      scheduledAt: istInstant(istDate(3), "10:00"),
    });
    await openTeam(page);
    await page.locator(`[data-member-row="${id}"]`).getByRole("button", { name: /^Change roles/ }).click();
    const dialog = page.locator("[data-role-dialog]");
    await nameIfEmpty(dialog);
    await roleBox(dialog, "Nurse").check();
    await roleBox(dialog, "Doctor").uncheck();
    await expect(dialog.locator("[data-doctor-removal]")).toContainText("Their upcoming appointments stay booked.");
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator("[data-future-visits]")).toHaveAttribute("data-future-visits", "1");
    await expect(dialog.getByText(/^1 upcoming appointment stays booked with /)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Done" })).toBeFocused();
    expect(rolesInDb(id)).toBe("nurse");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(dialog).toHaveCount(0);
  });
  test("Make owner: an Admin + Doctor is warned they leave the doctor list (setting off, with their open work) and ends as Owner only", async ({ page }) => {
    const { owner } = await ownClinic(page, "MultiRoleTransfer");
    const target = await addMemberToTenant(owner.tenantId, "admin");
    const id = membershipId(owner.tenantId, target.userId);
    setRolesInDb(id, ["admin", "doctor"]);
    psql(`update public.tenants set owner_is_practicing_doctor = false where id = '${owner.tenantId}'`);
    const patient = await seedPatient(owner.tenantId, owner.userId, `E2E Synthetic Transfer ${testTag()}`);
    await seedVisit({
      tenantId: owner.tenantId,
      patientId: patient.id,
      doctorId: target.userId,
      createdBy: owner.userId,
      status: "booked",
      originType: "scheduled",
      scheduledAt: istInstant(istDate(3), "10:00"),
    });
    await openTeam(page);
    const row = page.locator(`[data-member-row="${id}"]`);
    await expect(row.locator("[data-role-badges]")).toHaveAttribute("data-role-badges", "admin,doctor");
    await row.getByRole("button", { name: /^Make owner/ }).click();
    const dialog = page.locator("[data-transfer-dialog]");
    await expect(dialog.locator("[data-transfer-open-visits]")).toHaveAttribute("data-transfer-open-visits", "1");
    await expect(dialog.locator("[data-transfer-doctor-note]")).toContainText("They stop being listed as a doctor");
    await expect(dialog.locator("[data-transfer-doctor-note]")).toContainText("1 upcoming or open appointment stays booked");
    expect(await axeBlocking(page, "[data-transfer-dialog]")).toEqual([]);
    await dialog.getByRole("button", { name: "Make owner" }).click();
    await expect(page.getByText("They are now an owner of the clinic.")).toBeVisible();
    // An owner is never combined with other roles: the database and the row both say Owner only, without a reload.
    expect(rolesInDb(id)).toBe("owner");
    await expect(row.locator("[data-role-badges]")).toHaveAttribute("data-role-badges", "owner");
  });

  test("role editor: Save is off while the name is under 2 characters, and the dialog says why", async ({ page }) => {
    const { owner } = await ownClinic(page, "MultiRoleName");
    const nurse = await addMemberToTenant(owner.tenantId, "nurse");
    const id = membershipId(owner.tenantId, nurse.userId);
    await openTeam(page);
    await page.locator(`[data-member-row="${id}"]`).getByRole("button", { name: /^Change roles/ }).click();
    const dialog = page.locator("[data-role-dialog]");
    const name = dialog.getByRole("textbox", { name: /^Name/ });
    await name.fill("A");
    await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await expect(dialog.getByText("Enter a name of at least 2 characters to save.")).toBeVisible();
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(name).toHaveAccessibleDescription(/at least 2 characters/);
    await name.fill("Synthetic Nurse");
    await expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
    await expect(dialog.getByText("Enter a name of at least 2 characters to save.")).toHaveCount(0);
  });
});
