import type { ReactNode } from "react";
import { getActiveMembership } from "@/lib/auth/tenant";
import { withPageAuth } from "@/lib/auth/page";
import { hasPerm, type Permission } from "@/lib/permissions";
import { SettingsTabs } from "@/components/settings/settings-tabs";

/**
 * V2-11 11-03 (D-15; INFORMATION_ARCHITECTURE §2 Settings): Clinic, Team, Schedules, Plan & billing, Integrations under `/settings/*`. The old
 * addresses (`/staff`, `/settings/billing`, `/settings/developer`) answer 308 to the new ones (next.config.ts). The tabs come from the session's
 * role (no call); each page keeps its own guard.
 */
const GROUPS: ReadonlyArray<{ href: string; label: string; permission: Permission }> = [
  { href: "/settings/clinic", label: "Clinic", permission: "clinic:manage" },
  { href: "/settings/team", label: "Team", permission: "staff:invite" },
  { href: "/settings/schedules", label: "Schedules", permission: "clinic:manage" },
  { href: "/settings/plan", label: "Plan & billing", permission: "clinic:manage" },
  { href: "/settings/integrations", label: "Integrations", permission: "clinic:manage" },
];

async function SettingsLayout({ children }: { children: ReactNode }) {
  const { role } = await getActiveMembership();
  const items = GROUPS.filter((g) => hasPerm(role, g.permission)).map(({ href, label }) => ({ href, label }));
  return (
    <div className="flex flex-col">
      <SettingsTabs items={items} />
      {children}
    </div>
  );
}

export default withPageAuth(SettingsLayout);
