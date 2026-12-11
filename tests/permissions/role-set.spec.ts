/**
 * CLQ-19 (D10, D11, D12): the role-set helpers of `lib/permissions`, the role words of the staff list and the invitation email, and
 * the notification audiences. Pure; no database.
 */
import { describe, expect, it } from "vitest";
import { hasAnyRole, hasPerm, hasRole, parseRoleSet, permissionsOf, primaryRole, PERMISSION_KEYS } from "@/lib/permissions";
import { formatRoleList, formatStaffDisplayName } from "@/features/staff/formatters";
import { roleListLabel, renderInviteEmail } from "@/lib/email/templates/invite";
import { notificationAudienceFilter, notificationAudienceRoles } from "@/features/notifications/service";
import { isDirectoryDoctor } from "@/features/staff/doctors";
import { assignableRolesSchema } from "@/features/staff/schema";

describe("the union (D11)", () => {
  it("a set holds a permission when any of its roles does; an empty or missing set holds nothing", () => {
    expect(hasPerm(["receptionist"], "vitals:edit")).toBe(false);
    expect(hasPerm(["nurse"], "billing:collect")).toBe(false);
    expect(hasPerm(["nurse", "receptionist"], "vitals:edit") && hasPerm(["nurse", "receptionist"], "billing:collect")).toBe(true);
    expect(hasPerm(["admin", "doctor"], "billing:refund") && hasPerm(["admin", "doctor"], "consultations:edit")).toBe(true);
    expect(hasPerm([], "clinic:view")).toBe(false);
    expect(hasPerm(undefined as never, "clinic:view")).toBe(false);
    expect(permissionsOf(["owner"]).size).toBe(PERMISSION_KEYS.length);
    expect([...permissionsOf(["nurse", "receptionist"])]).toEqual(
      PERMISSION_KEYS.filter((k) => hasPerm(["nurse"], k) || hasPerm(["receptionist"], k)),
    );
  });

  it("hasRole / hasAnyRole read the set, never a single role", () => {
    expect(hasRole(["admin", "doctor"], "doctor")).toBe(true);
    expect(hasAnyRole(["doctor", "nurse"], ["owner", "admin"])).toBe(false);
    expect(hasAnyRole(["admin", "nurse"], ["owner", "admin"])).toBe(true);
  });
});

describe("role sets from outside (database rows, cookies)", () => {
  it("parseRoleSet keeps a valid set in the fixed order and refuses everything else", () => {
    expect(parseRoleSet(["receptionist", "doctor", "admin"])).toEqual(["admin", "doctor", "receptionist"]);
    expect(parseRoleSet(["owner"])).toEqual(["owner"]);
    for (const bad of [[], ["owner", "doctor"], ["nurse", "nurse"], ["superuser"], [null], "nurse", null, undefined, {}]) {
      expect(parseRoleSet(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("primaryRole is the database's derived role (owner > admin > doctor > nurse > receptionist), display only", () => {
    expect(primaryRole(["nurse", "receptionist"])).toBe("nurse");
    expect(primaryRole(["admin", "doctor"])).toBe("admin");
    expect(primaryRole([])).toBeUndefined();
  });

  it("the invite/editor schema: one to four of admin, doctor, nurse, receptionist; never owner; no duplicate; fixed order", () => {
    expect(assignableRolesSchema.parse(["receptionist", "nurse"])).toEqual(["nurse", "receptionist"]);
    for (const bad of [[], ["owner"], ["nurse", "nurse"], ["admin", "doctor", "nurse", "receptionist", "nurse"]]) {
      expect(assignableRolesSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("display (D9, D10)", () => {
  it("the staff list and the email name every role in the fixed order", () => {
    expect(formatRoleList(["receptionist", "nurse"])).toBe("Nurse and Receptionist");
    expect(formatRoleList(["nurse", "doctor", "admin"])).toBe("Admin, Doctor and Nurse");
    expect(formatRoleList(["doctor"])).toBe("Doctor");
    expect(roleListLabel(["receptionist", "nurse"])).toBe("Nurse and Receptionist");
    expect(roleListLabel(["<script>"])).toBe("Staff member");
    const mail = renderInviteEmail({ clinicName: "Synthetic Clinic", roles: ["receptionist", "nurse"], joinUrl: "https://app.example.test/join?token=x", expiresAt: "2030-01-01T00:00:00Z" });
    expect(mail.text).toContain("as Nurse and Receptionist.");
    // A row without `roles` (pre-CLQ-19) still names its one role.
    expect(renderInviteEmail({ clinicName: "C", role: "doctor", joinUrl: "https://app.example.test/join", expiresAt: "x" }).text).toContain("as Doctor.");
  });

  it("\"Dr.\" is added when the member holds doctor among their roles", () => {
    expect(formatStaffDisplayName("Synthetic Rao", ["admin", "doctor"])).toBe("Dr. Synthetic Rao");
    expect(formatStaffDisplayName("Synthetic Rao", ["admin"])).toBe("Synthetic Rao");
    expect(formatStaffDisplayName("Synthetic Rao", "doctor")).toBe("Dr. Synthetic Rao");
  });
});

describe("audiences and directories over the set", () => {
  it("notifications: the union of the role audiences", () => {
    expect(notificationAudienceRoles(["doctor"])).toEqual(["doctor"]);
    expect(notificationAudienceRoles(["nurse", "receptionist"])).toEqual(["nurse", "receptionist"]);
    expect(notificationAudienceRoles(["admin", "doctor"])).toEqual(["owner", "admin", "doctor", "receptionist"]);
    expect(notificationAudienceFilter("u1", ["doctor", "nurse"])).toBe(
      "recipient_user_id.eq.u1,and(recipient_user_id.is.null,recipient_role.in.(doctor,nurse)),and(recipient_user_id.is.null,recipient_role.is.null)",
    );
  });

  it("the doctor directory: anyone holding doctor, or a practising owner; never the admin role alone", () => {
    expect(isDirectoryDoctor(["admin", "doctor"], false)).toBe(true);
    expect(isDirectoryDoctor(["admin"], true)).toBe(false);
    expect(isDirectoryDoctor(["owner"], true)).toBe(true);
    expect(isDirectoryDoctor(["owner"], false)).toBe(false);
  });
});
