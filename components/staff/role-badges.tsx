import React from "react";
import { Badge, type BadgeColor } from "@/components/ui/badge";
import type { UserRole } from "@/lib/db/types";
import { ROLE_LABEL, sortRoles } from "./roles";

const ROLE_COLOR: Record<UserRole, BadgeColor> = { owner: "primary", admin: "primary", doctor: "info", nurse: "success", receptionist: "warning" };

/**
 * CLQ-19 (PO D10): one badge per role, always in the order Owner, Admin, Doctor, Nurse, Receptionist. The badges are a list, so a screen reader
 * hears "Roles, list, 2 items, Nurse, Receptionist".
 */
export function RoleBadges({ roles, label = "Roles" }: { roles: readonly UserRole[]; label?: string }) {
  const sorted = sortRoles(roles);
  return (
    <ul aria-label={label} className="flex flex-wrap items-center gap-1.5" data-role-badges={sorted.join(",")}>
      {sorted.map((r) => (
        <li key={r}>
          <Badge color={ROLE_COLOR[r]} size="sm">
            {ROLE_LABEL[r]}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
