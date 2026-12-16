import type { ReactNode } from "react";
import { getActiveMembership } from "@/lib/auth/tenant";
import { withPageAuth } from "@/lib/auth/page";
import { hasPerm, hasRole, type Permission } from "@/lib/permissions";
import { SettingsTabs } from "@/components/settings/settings-tabs";
import { AI_SETTINGS_TITLE } from "@/lib/integrations/ai/terms";

/**
 * V2-11 11-03 (D-15; INFORMATION_ARCHITECTURE §2 Settings): Clinic, Team, Schedules, Plan & billing, Integrations (and, 11-07, AI for the owner) under `/settings/*`. The old
 * addresses (`/staff`, `/settings/billing`, `/settings/developer`) answer 308 to the new ones (next.config.ts). The tabs come from the session's
 * role (no call); each page keeps its own guard.
 */
const GROUPS: ReadonlyArray<{ href: string; label: string; permission: Permission | null; ownerOnly?: boolean }> = [
  { href: "/settings/clinic", label: "Clinic", permission: "clinic:manage" },
  { href: "/settings/team", label: "Team", permission: "staff:invite" },
  { href: "/settings/schedules", label: "Schedules", permission: "clinic:manage" },
  { href: "/settings/plan", label: "Plan & billing", permission: "clinic:manage" },
  { href: "/settings/integrations", label: "Integrations", permission: "clinic:manage" },
  // V2-11 11-07 (review I L-4): the V2-12B AI page (owner only: the page refuses other roles); its reviewed preview title (AI-02).
  { href: "/settings/ai", label: AI_SETTINGS_TITLE, permission: "clinic:manage", ownerOnly: true },
  // CLQ-24: links to the public legal pages (Terms, Privacy, Refunds, Shipping, Contact); no permission, they are public.
  { href: "/settings/legal", label: "Legal", permission: null },
];

async function SettingsLayout({ children }: { children: ReactNode }) {
  const { roles } = await getActiveMembership();
  const items = GROUPS.filter((g) => (g.permission === null || hasPerm(roles, g.permission)) && (!g.ownerOnly || hasRole(roles, "owner"))).map(({ href, label }) => ({ href, label }));
  return (
    <div className="flex flex-col">
      <SettingsTabs items={items} />
      {children}
    </div>
  );
}

export default withPageAuth(SettingsLayout);
