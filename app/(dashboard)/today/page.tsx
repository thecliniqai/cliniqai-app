import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { getOpenAmendments, getTodayBoard } from "@/features/today/queries";
import { groupIntoLanes, nextUp } from "@/features/today/schema";
import { hasAnyPerm, pickTodayMode, rolesOf, TODAY_MODE_COOKIE, todayModesFor } from "@/components/staff/lane-b-contract";
import { getPatientSnapshot } from "@/features/consultation/service";
import { activeEntitlements } from "@/lib/entitlements/require-entitlement";
import type { SnapshotPanelData } from "@/components/today/patient-snapshot-panel";
import { TodayBoardView } from "@/components/today/today-board";
import { InstallCard } from "@/components/shell/install-card";
import { FinishSetupCard } from "@/components/today/finish-setup-card";
import { readSetupChecklist } from "@/features/onboarding/queries";
import { HydrationBoundary } from "@tanstack/react-query";
import { createRequestQueryClient, dehydrateRequest } from "@/lib/query/server";
import { queryKeys } from "@/lib/query/keys";

/**
 * Today (V2-08 08-03a, P1-29; R-10, R-14): the front desk's day in one live screen. The board is read on the server through
 * the user's own session (`getTodayBoard`: explicit columns, RLS decides what a role sees); the client keeps it live
 * (Realtime signals with a polling fallback) by asking for a fresh render. `?mode=front|triage|doctor` (R-14): the default is
 * the role's own (doctor: their queue; nurse: triage; others: the front desk's day); an owner toggles front and doctor. The
 * doctor's mode, for a doctor or a practising owner, reads only that doctor's visits. 08-03b: this screen replaced the v1
 * dashboard (`/`), queue (`/queue`) and cabin (`/cabin`), which now redirect here.
 * V2-09e 09E-03 (R-14): the page still reads the board once on the server (first paint, no spinner) and hands it to the client's
 * query for this clinic and mode (`HydrationBoundary`); every later refresh is one `GET /api/today/board` into the same query.
 * CLQ-19 (PO D2): a member with several roles gets the union of their modes (doctor > front desk > triage, the first is the default) and the switch;
 * without `?mode=`, the mode last chosen on this device (`today_mode` cookie) opens when they may use it. Every action offered is the union of
 * the roles' permissions; the server and the database decide again on each request.
 */
/** The mode last chosen on this device (D2); none outside a request (a render without one keeps the default). */
async function rememberedTodayMode(): Promise<string | undefined> {
  try {
    return (await cookies()).get(TODAY_MODE_COOKIE)?.value;
  } catch {
    return undefined;
  }
}

async function TodayPage(props: { searchParams: Promise<{ mode?: string }> }) {
  const { mode: requested } = await props.searchParams;
  let ctx;
  try {
    ctx = await requireServiceContext("appointments:view");
  } catch (err) {
    // 05-10b: a clinic that is not `full` goes to its locked/onboarding page, not to sign-in.
    await redirectIfTenantLocked(err);
    redirect("/login");
  }

  // CLQ-19 lane B contract: `ctx.roles` (replace `rolesOf(ctx)`), `todayModesFor(roles)` and `hasPerm(roles, …)` come from the server lane.
  const roles = rolesOf(ctx);
  const modes = todayModesFor(roles);
  const remembered = await rememberedTodayMode();
  const mode = pickTodayMode(modes, requested, remembered);
  // CLQ-13 B1: the "Finish setup" list for owner and admin (`readSetupChecklist` checks `clinic:manage` itself; null otherwise).
  // Started beside the board read, so it adds no round trip of its own.
  const setupChecklistRead = hasAnyPerm(roles, "clinic:manage") ? readSetupChecklist(ctx).catch(() => null) : Promise.resolve(null);
  // 09E-06 (R-9, R-12): one SQL read (`today_board`) answers the board and the clinic versions it reflects in the same snapshot, so the versions are the
  // exact basis of the live core (no lower bound, no second call). A read whose versions could not be given hands the screen no basis (one extra re-read).
  const result = await getTodayBoard(ctx, { mode, doctorId: mode === "doctor" ? ctx.userId : undefined });
  if (!result.ok) throw new Error("Today could not be loaded.");
  const { board, versions } = result;

  // Doctor mode (V2-09b 09B-04a): the Next patient's snapshot when the clinic has `assist.snapshot`, and the doctor's open amendments. Both are read on the
  // session's own context under RLS; a failed or refused read leaves the panel out.
  let snapshotPanel: SnapshotPanelData | null = null;
  let openAmendments: Awaited<ReturnType<typeof getOpenAmendments>> = [];
  if (mode === "doctor") {
    openAmendments = await getOpenAmendments(ctx);
    let entitled = new Map<string, { enabled: boolean }>();
    try {
      entitled = await activeEntitlements();
    } catch {
      // no Smart Assist for this clinic
    }
    const next = nextUp(groupIntoLanes(board.rows, "doctor"));
    if (next && entitled.get("assist.snapshot")?.enabled === true) {
      const snapshot = await getPatientSnapshot(ctx, next.patientId, next.visitId);
      if (snapshot) snapshotPanel = { patientId: next.patientId, snapshot, flags: entitled.get("assist.vitals")?.enabled === true };
    }
  }

  const setupChecklist = await setupChecklistRead;

  const queryClient = createRequestQueryClient();
  queryClient.setQueryData(queryKeys.today(ctx.tenantId, mode), board);
  return (
    <HydrationBoundary state={dehydrateRequest(queryClient)}>
      <div className="flex flex-col gap-3">
        {setupChecklist ? <FinishSetupCard checklist={setupChecklist} tenantId={ctx.tenantId} /> : null}
        <InstallCard />
        <TodayBoardView
          key={mode}
          tenantId={ctx.tenantId}
          mode={mode}
          modes={modes}
          canRegister={hasAnyPerm(roles, "patients:edit")}
          canWalkIn={hasAnyPerm(roles, "appointments:edit")}
          canConsult={hasAnyPerm(roles, "consultations:edit")}
          canCollect={hasAnyPerm(roles, "billing:collect")}
          canRefund={hasAnyPerm(roles, "billing:refund")}
          snapshotPanel={snapshotPanel}
          openAmendments={openAmendments}
          versions={versions ?? undefined}
        />
      </div>
    </HydrationBoundary>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(TodayPage);
