import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { getActiveMembership } from "@/lib/auth/tenant";
import { hasPerm } from "@/lib/permissions";
import { withPageAuth } from "@/lib/auth/page";

/** V2-11 11-03: the Schedules page's permission redirect (no clinic:manage -> Today; a doctor edits their own hours in My Profile). */
async function SchedulesLayout({ children }: { children: ReactNode }) {
  const { roles } = await getActiveMembership();
  if (!hasPerm(roles, "clinic:manage")) redirect("/today");
  return <>{children}</>;
}

export default withPageAuth(SchedulesLayout);
