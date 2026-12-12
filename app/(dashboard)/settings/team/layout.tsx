import type { ReactNode } from "react";
import { redirect } from "next/navigation";
import { getActiveMembership } from "@/lib/auth/tenant";
import { hasPerm } from "@/lib/permissions";
import { withPageAuth } from "@/lib/auth/page";

/** V2-11 11-03: the Team page's permission redirect (no staff:invite -> Today) runs above the segment's `loading.tsx`, so a full load answers 307. */
async function TeamLayout({ children }: { children: ReactNode }) {
  const { roles } = await getActiveMembership();
  if (!hasPerm(roles, "staff:invite")) redirect("/today");
  return <>{children}</>;
}

export default withPageAuth(TeamLayout);
