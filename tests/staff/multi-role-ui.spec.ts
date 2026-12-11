/**
 * CLQ-19 UI lane: the pure rules and the server-rendered markup behind the multi-role screens (the repository has no DOM test environment; the
 * interactions are proved in a browser by tests/e2e/settings/team-multi-role.spec.ts). Covered here:
 *   - D10: roles always show in the order Owner, Admin, Doctor, Nurse, Receptionist (helpers, badges, the invite notice);
 *   - D3: owner is never offered as a checkbox; the group is a named fieldset with an alert for "none chosen";
 *   - D2: Today's modes for a role set (doctor > front > triage; an owner keeps front desk first) and the mode picked from ?mode= / the device cookie;
 *   - IA §3.1: the union navigation keeps at most four BottomBar cells, the rest goes to More;
 *   - the role editor's refusal texts (LAST_ADMIN, STALE_ROLES, OWNER_VIA_TRANSFER) and the D6 future-bookings warning.
 * Synthetic data only.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ASSIGNABLE_ROLES, roleDiff, rolesText, sameRoles, sortRoles } from "@/components/staff/roles";
import { RoleBadges } from "@/components/staff/role-badges";
import { RoleCheckboxes } from "@/components/settings/team/role-checkboxes";
import { inviteNotice } from "@/components/staff/invite-notice";
import { navForRoles, pickTodayMode, rolesOf, todayModesFor } from "@/components/staff/lane-b-contract";
import { futureVisitsWarning, roleChangeError } from "@/components/settings/team/role-messages";
import { inviteStaffRoles, setMemberRoles } from "@/components/settings/team/lane-b-actions";
import { navForRole } from "@/lib/nav/nav-for-role";
import type { UserRole } from "@/lib/db/types";

const ALL: UserRole[] = ["receptionist", "nurse", "doctor", "admin", "owner"];

/** Every non-empty subset of the four assignable roles (15). */
function subsets(): UserRole[][] {
  const out: UserRole[][] = [];
  for (let mask = 1; mask < 1 << ASSIGNABLE_ROLES.length; mask++) out.push(ASSIGNABLE_ROLES.filter((_, i) => mask & (1 << i)));
  return out;
}

describe("D10: the fixed role order", () => {
  it("sorts any input into Owner, Admin, Doctor, Nurse, Receptionist, dropping unknown values and duplicates", () => {
    expect(sortRoles(ALL)).toEqual(["owner", "admin", "doctor", "nurse", "receptionist"]);
    expect(sortRoles(["receptionist", "nurse", "receptionist", "superuser", 7])).toEqual(["nurse", "receptionist"]);
    expect(sortRoles([])).toEqual([]);
  });

  it("names a set in words, in that order", () => {
    expect(rolesText(["receptionist", "nurse"])).toBe("Nurse and Receptionist");
    expect(rolesText(["nurse", "admin", "doctor"])).toBe("Admin, Doctor and Nurse");
    expect(rolesText(["doctor"])).toBe("Doctor");
    expect(rolesText([])).toBe("");
  });

  it("compares sets, not arrays, and reports what was added and removed", () => {
    expect(sameRoles(["nurse", "receptionist"], ["receptionist", "nurse", "nurse"])).toBe(true);
    expect(sameRoles(["nurse"], ["nurse", "doctor"])).toBe(false);
    expect(roleDiff(["receptionist", "doctor"], ["nurse", "receptionist", "admin"])).toEqual({ added: ["admin", "nurse"], removed: ["doctor"] });
  });

  it("renders one badge per role, in the fixed order, as a named list", () => {
    const html = renderToStaticMarkup(createElement(RoleBadges, { roles: ["receptionist", "doctor", "nurse"], label: "Roles of Synthetic Staff" }));
    expect(html).toContain('aria-label="Roles of Synthetic Staff"');
    expect(html).toContain('data-role-badges="doctor,nurse,receptionist"');
    const order = ["Doctor", "Nurse", "Receptionist"].map((label) => html.indexOf(`>${label}<`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html.match(/<li>/g)).toHaveLength(3);
  });

  it("a member without a role set yet is a set of one (lane B adapter)", () => {
    expect(rolesOf({ role: "nurse" })).toEqual(["nurse"]);
    expect(rolesOf({ role: "nurse", roles: [] })).toEqual(["nurse"]);
    expect(rolesOf({ role: "nurse", roles: ["receptionist", "nurse"] })).toEqual(["nurse", "receptionist"]);
  });
});

describe("the role checkbox group", () => {
  const render = (props: Partial<Parameters<typeof RoleCheckboxes>[0]> = {}) =>
    renderToStaticMarkup(createElement(RoleCheckboxes, { idPrefix: "t", options: ASSIGNABLE_ROLES, value: [], onChange: () => undefined, ...props }));

  it("offers admin, doctor, nurse and receptionist in the fixed order, never owner (D3)", () => {
    expect(ASSIGNABLE_ROLES).not.toContain("owner");
    const assignable = [...render().matchAll(/data-role-option="(\w+)"/g)].map((m) => m[1]);
    expect(assignable).toEqual(["admin", "doctor", "nurse", "receptionist"]);
    // An admin inviting: the caller leaves Admin out (owner-only invitation rule); the order holds.
    const noAdmin = [...render({ options: ["receptionist", "nurse", "doctor"] }).matchAll(/data-role-option="(\w+)"/g)].map((m) => m[1]);
    expect(noAdmin).toEqual(["doctor", "nurse", "receptionist"]);
  });

  it("is a fieldset named by its legend; each box is a labelled checkbox with its own hint", () => {
    const html = render({ value: ["nurse"] });
    expect(html).toMatch(/<fieldset[^>]*>\s*<legend[^>]*>Roles/);
    expect(html).toContain("(choose at least one)");
    for (const r of ASSIGNABLE_ROLES) {
      expect(html).toContain(`id="t-${r}"`);
      expect(html).toContain(`for="t-${r}"`);
      expect(html).toContain(`aria-describedby="t-${r}-hint"`);
    }
    expect(html).toMatch(/id="t-nurse"[^>]*aria-checked="true"|aria-checked="true"[^>]*id="t-nurse"/);
    expect(html).toMatch(/id="t-doctor"[^>]*aria-checked="false"|aria-checked="false"[^>]*id="t-doctor"/);
    expect(html).not.toContain('role="alert"');
  });

  it("shows the 'none chosen' error as an alert tied to the group", () => {
    const html = render({ error: "Choose at least one role." });
    expect(html).toMatch(/<fieldset[^>]*aria-describedby="t-error"/);
    expect(html).toMatch(/<p id="t-error" role="alert"[^>]*>.*Choose at least one role\./);
  });
});

describe("the invitation notice names the stored role set", () => {
  it("joins a set in the fixed order, and keeps the single-role wording", () => {
    const email = "synthetic-staff@example.test";
    expect(inviteNotice(email, { outcome: "already_pending", roles: ["receptionist", "nurse"] })).toBe(
      `An invitation for ${email} as nurse and receptionist is already pending. No new email was sent; resend it from the list if needed.`,
    );
    expect(inviteNotice(email, { outcome: "replaced", roles: ["doctor", "admin"], previousRoles: ["nurse"] })).toBe(
      `The pending nurse invitation for ${email} was cancelled. A new admin and doctor invitation was sent.`,
    );
    expect(inviteNotice(email, { outcome: "replaced", role: "doctor", previousRole: "nurse" })).toBe(
      `The pending nurse invitation for ${email} was cancelled. A new doctor invitation was sent.`,
    );
    expect(inviteNotice(email, { outcome: "sent", roles: ["nurse"] })).toBe(`Invitation created for ${email}.`);
  });
});

describe("D2: Today's modes", () => {
  it("one role keeps its own modes; an owner opens on the front desk with My queue beside it", () => {
    expect(todayModesFor(["receptionist"])).toEqual(["front"]);
    expect(todayModesFor(["nurse"])).toEqual(["triage"]);
    expect(todayModesFor(["doctor"])).toEqual(["doctor"]);
    expect(todayModesFor(["admin"])).toEqual(["front"]);
    expect(todayModesFor(["owner"])).toEqual(["front", "doctor"]);
  });

  it("several roles get the union, ordered doctor > front desk > triage", () => {
    expect(todayModesFor(["receptionist", "nurse"])).toEqual(["front", "triage"]);
    expect(todayModesFor(["admin", "doctor"])).toEqual(["doctor", "front"]);
    expect(todayModesFor(["doctor", "nurse"])).toEqual(["doctor", "triage"]);
    expect(todayModesFor(["admin", "doctor", "nurse", "receptionist"])).toEqual(["doctor", "front", "triage"]);
    for (const set of subsets()) {
      const modes = todayModesFor(set);
      expect(modes.length).toBeGreaterThan(0);
      expect(new Set(modes).size).toBe(modes.length);
    }
  });

  it("picks ?mode= when allowed, else the mode remembered on this device, else the first", () => {
    const modes = todayModesFor(["receptionist", "nurse"]);
    expect(pickTodayMode(modes, "triage", "front")).toBe("triage");
    expect(pickTodayMode(modes, undefined, "triage")).toBe("triage");
    expect(pickTodayMode(modes, "doctor", "triage")).toBe("triage"); // a mode this user may not use is ignored
    expect(pickTodayMode(modes, null, "doctor")).toBe("front"); // a cookie from another user of this device is ignored too
    expect(pickTodayMode(modes, undefined, undefined)).toBe("front");
  });
});

describe("IA §3.1: the union navigation", () => {
  it("offers every destination any of the roles has, and never more than four BottomBar cells", () => {
    for (const set of subsets()) {
      const model = navForRoles(set);
      expect(model.bottom.length).toBeLessThanOrEqual(4);
      const ids = new Set([...model.primary, ...model.secondary].map((d) => d.id));
      for (const r of set) for (const d of [...navForRole(r).primary, ...navForRole(r).secondary]) expect(ids.has(d.id)).toBe(true);
      // Every bottom cell is a primary destination; whatever primary is not on the bar is reachable under More.
      for (const id of model.bottom) expect(model.primary.some((d) => d.id === id)).toBe(true);
      expect(model.home).toBe("/today");
    }
  });

  it("admin + doctor: Team and the doctor's 'My Schedule', five primary destinations, four on the bar, the fifth in More", () => {
    const model = navForRoles(["admin", "doctor"]);
    expect(model.secondary.map((d) => d.id)).toContain("team");
    expect(model.primary.find((d) => d.id === "schedule")?.label).toBe("My Schedule");
    expect(model.primary.length).toBeGreaterThan(4);
    expect(model.bottom).toHaveLength(4);
    expect(model.primary.filter((d) => !model.bottom.includes(d.id)).length).toBeGreaterThan(0);
  });

  it("receptionist + nurse: the front desk's destinations (Collections, the Schedule as primary) and the new-visit actions", () => {
    const model = navForRoles(["receptionist", "nurse"]);
    expect(model.primary.map((d) => d.id)).toEqual(expect.arrayContaining(["today", "schedule", "patients", "collections"]));
    expect(model.newActions.map((a) => a.id)).toEqual(expect.arrayContaining(["walk-in", "register", "book"]));
  });
});

describe("the role editor's texts", () => {
  it("explains each refusal in fixed words, never database text", () => {
    expect(roleChangeError("LAST_ADMIN")).toMatch(/last admin/);
    expect(roleChangeError("STALE_ROLES")).toMatch(/another device/);
    expect(roleChangeError("OWNER_VIA_TRANSFER")).toMatch(/Make owner/);
    expect(roleChangeError("SOMETHING_NEW", "A fixed action message.")).toBe("A fixed action message.");
    expect(roleChangeError("SOMETHING_NEW")).toBe("The roles could not be saved. Try again.");
  });

  it("D6: counts the upcoming appointments that stay booked", () => {
    expect(futureVisitsWarning(1, "Synthetic Doctor")).toBe("1 upcoming appointment stays booked with Synthetic Doctor. Reassign it from the Schedule.");
    expect(futureVisitsWarning(3, "Synthetic Doctor")).toBe("3 upcoming appointments stay booked with Synthetic Doctor. Reassign them from the Schedule.");
  });
});

describe("lane B adapters before integration", () => {
  it("never narrows a role set to one role: a multi-role invite or role change is refused, nothing is sent", async () => {
    expect(await inviteStaffRoles({ email: "synthetic@example.test", roles: ["receptionist", "nurse"] })).toEqual({
      success: false,
      error: "Choosing more than one role is not available yet.",
    });
    expect(await setMemberRoles({ membershipId: "00000000-0000-4000-8000-000000000000", roles: ["nurse"], expectedRoles: ["receptionist"] })).toMatchObject({
      ok: false,
      code: "NOT_INTEGRATED",
    });
  });
});
