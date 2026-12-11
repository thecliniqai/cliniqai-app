import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { getActiveMembership } from "@/lib/auth/tenant";
import { hasPerm } from "@/lib/permissions";
import { withPageAuth } from "@/lib/auth/page";

/**
 * V2-10 10-05: the register's permission redirect (no `billing:view` → Today) runs here, above the segment's `loading.tsx`, so a full page load still
 * answers 307 (as the reports layout, 06-04b). The page keeps its own guard.
 */
async function BillingCollectionsLayout({ children }: { children: ReactNode }) {
  const { roles } = await getActiveMembership();
  if (!hasPerm(roles, "billing:view")) redirect("/today");
  return <>{children}</>;
}

export default withPageAuth(BillingCollectionsLayout);
