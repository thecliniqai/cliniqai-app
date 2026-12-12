"use server";

import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { requirePermission } from "@/lib/permissions/guards";
import { acceptInvite as acceptInviteFlow, type AcceptInviteResult } from "@/features/auth/invite-flows";
import { resolveServiceContext } from "@/lib/auth/context";
import { forgetSessionContext, MultipleClinicsSelectionRequiredError, NoClinicMembershipError } from "@/lib/auth/tenant";
import { clientErrorMessage } from "@/lib/errors/client-message";
import * as staffService from "./service";
import type { RemoveStaffResult, TenantDoctorInfo, TenantStaffInfo } from "./service";
import { assignableRolesSchema, removeStaffSchema, type SetMemberRolesInput } from "./schema";
import { hasAnyRole, hasRole, parseRoleSet, primaryRole } from "@/lib/permissions";
import { UserRole } from "@/lib/db/types";
import { errorTag, log, logWord } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { mapDbError, type DbErrorMessages } from "@/lib/db/errors";
import { markAction } from "@/lib/observability/db-timing";
import { contextFailureToAppError } from "@/lib/commands/context-error";
import { appError, type Result } from "@/lib/errors/app-error";
import { recentAuthRefusalAfterDb, requireRecentAuth } from "@/lib/auth/recent-auth";
import { enforce } from "@/lib/rate-limit/limit";

// CLQ-19 (D1, D3, D9): any non-empty set of admin, doctor, nurse and receptionist; owner is never invitable.
const inviteStaffSchema = z.object({
  email: z.string().email("Please enter a valid email address."),
  roles: assignableRolesSchema,
});

/**
 * What the invitation call did (V2-05 05-12, M-REINVITE), so the owner is told which happened:
 *   - `sent`: a new invitation, emailed;
 *   - `replaced`: a pending invitation to the same address for another role (`previousRole`) was revoked and a new
 *     one, for the role asked, was emailed;
 *   - `already_pending`: an invitation for the same address is still pending; nothing new was sent.
 * `role` is the role the invitation in the database carries (000094, re-verification N-2), never the role requested: when
 * two invitations to one address race, the pending one may carry another role, and the owner is told that role. It is
 * absent only when the database did not name it (a database older than 000094); the notice then names no role.
 */
export type InviteStaffOutcome = "sent" | "replaced" | "already_pending";

export type InviteStaffResult =
  | {
      success: true;
      inviteId: string;
      outcome: InviteStaffOutcome;
      /** The highest of `roles` (display; kept for the notice until it names every role). */
      role?: UserRole;
      /** CLQ-19 (D9): every role the stored invitation grants (never the roles requested, N-2). */
      roles?: UserRole[];
      previousRole?: UserRole;
      /** CLQ-19: every role of the pending invitation that was replaced. */
      previousRoles?: UserRole[];
    }
  | { success: false; error: string };

/**
 * CLQ-19: the invite input. `roles` is the role list; a single `role` (or FormData `role`) is the pre-CLQ-19 form, read as a
 * one-role list until the invite sheet sends `roles`.
 */
export type InviteStaffInput = FormData | { email: string; roles: readonly string[] } | { email: string; role: string };

/**
 * V2-12A 12A-02 (D-14): invitation sends (invite and resend) are limited per clinic, 20 per hour (`invite.tenant`); the
 * clinic is the session's, derived by the database. Refused before anything is written or enqueued.
 */
const INVITE_RATE_LIMITED_MESSAGE = "This clinic has sent too many invitations in the last hour. Try again later.";


/** Fixed texts for the `invite_staff` refusals (V2-05 05-07a); never database text. */
const INVITE_STAFF_MESSAGES: DbErrorMessages = {
  ALREADY_MEMBER: "This person is already a member of the clinic.",
  INPUT_INVALID: "Please enter a valid email address and at least one role.",
  OWNER_VIA_TRANSFER: "The owner role cannot be given by invitation. Invite them, then use Make owner.",
  FORBIDDEN: "You do not have permission to invite staff.",
  INTERNAL: "Unable to create staff invitation. Please try again.",
};

function rawInviteRoles(input: InviteStaffInput): unknown {
  if (input instanceof FormData) {
    const many = input.getAll("roles");
    if (many.length > 0) return many;
    const one = input.get("role");
    return one === null ? undefined : [one];
  }
  if (input && typeof input === "object" && "roles" in input) return input.roles;
  if (input && typeof input === "object" && "role" in input) return [input.role];
  return undefined;
}

export async function inviteStaff(input: InviteStaffInput): Promise<InviteStaffResult> {
  await markAction("staff.invite_staff");
  const rawEmail = input instanceof FormData ? input.get("email") : input?.email;
  const rawRoles = rawInviteRoles(input);
  if (Array.isArray(rawRoles) && rawRoles.includes("owner")) {
    return { success: false, error: INVITE_STAFF_MESSAGES.OWNER_VIA_TRANSFER as string };
  }

  const parseResult = inviteStaffSchema.safeParse({
    email: rawEmail,
    roles: rawRoles,
  });

  if (!parseResult.success) {
    return {
      success: false,
      error: parseResult.error.issues[0]?.message ?? "Invalid input.",
    };
  }

  const { email, roles } = parseResult.data;
  const withAdmin = roles.includes("admin");
  const supabase = await createClient();

  try {
    // 1. Enforce permission server-side
    const session = await requirePermission(supabase, "staff:invite", "full", { sensitive: "staff.invite" });

    // Owner/admin invitations are owner-only (P0-02). The invitations INSERT policy (000019) enforces the same rule.
    if (withAdmin && !hasRole(session.roles, "owner")) {
      return { success: false, error: "Only a clinic owner can invite an admin." };
    }
    // V2-11 11-07b (D-11): an admin invitation grants the role when it is consumed: recent authentication first (before the
    // limiter is spent and before anything is written; `invite_staff` repeats it in the database for owner/admin roles).
    if (withAdmin) {
      const recent = await requireRecentAuth("staff.invite", "sensitive");
      if (!recent.ok) return { success: false, error: recent.error };
    }

    const limit = await enforce(supabase, "invite.tenant");
    if (!limit.ok) return { success: false, error: INVITE_RATE_LIMITED_MESSAGE };

    // 2. V2-05 05-07a (AUTH-06): invitations are created only by the invite_staff RPC (the INSERT privilege is revoked).
    // The clinic is the session's (ctx.tenantId); the database accepts it only if the caller holds staff:invite there
    // (the active clinic), keeps owner/admin invitations owner-only, returns an existing pending invitation for the same
    // address (deduped) and enqueues the send job in the same transaction. No token exists until the email handler
    // mints it at send time (R-30), so none can be returned or logged here.
    const { data, error } = await (
      supabase.rpc as unknown as (
        name: "invite_staff",
        args: { p_tenant: string; p_email: string; p_roles: UserRole[] }
      ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>
    )("invite_staff", { p_tenant: session.tenantId, p_email: email, p_roles: roles });

    if (error) {
      if (error.message === "RECENT_AUTH_REQUIRED") return { success: false, error: await recentAuthRefusalAfterDb("staff.invite") };
      if (error.code === "42501" && error.message === "OWNER_REQUIRED") {
        // Inviting an admin, or (05-12) replacing a pending admin invitation with another role: both are owner-only.
        return { success: false, error: "Only a clinic owner can invite an admin or change a pending admin invitation." };
      }
      const mapped = mapDbError(error, INVITE_STAFF_MESSAGES);
      if (mapped.code === "INTERNAL") {
        log.error({ event: "staff.invite_insert.failed", code: errorTag(error), requestId: await getRequestId() });
      }
      return { success: false, error: mapped.message };
    }

    const row = (data ?? {}) as { id?: unknown; deduped?: unknown; roles?: unknown; replaced_roles?: unknown };
    const inviteId = row.id;
    if (typeof inviteId !== "string" || typeof row.deduped !== "boolean") {
      log.error({ event: "staff.invite_insert.failed", code: "result_shape", requestId: await getRequestId() });
      return { success: false, error: INVITE_STAFF_MESSAGES.INTERNAL as string };
    }
    // N-2 (000094): the stored roles, as the database answered them; never the requested `roles`.
    const stored = parseRoleSet(row.roles);
    const withRole = stored ? { role: primaryRole(stored), roles: stored } : {};
    if (row.deduped) return { success: true, inviteId, outcome: "already_pending", ...withRole };
    const replaced = parseRoleSet(row.replaced_roles);
    if (replaced) {
      return { success: true, inviteId, outcome: "replaced", ...withRole, previousRole: primaryRole(replaced), previousRoles: replaced };
    }
    return { success: true, inviteId, outcome: "sent", ...withRole };
  } catch (err: unknown) {
    // Session and permission refusals keep their fixed text; anything else gets a fixed message (IR-L2).
    const known =
      err instanceof NoClinicMembershipError ||
      err instanceof MultipleClinicsSelectionRequiredError ||
      (err instanceof Error && err.message === "Unauthenticated");
    return {
      success: false,
      error: known
        ? (err as Error).message
        : clientErrorMessage(err, "Failed to invite staff.", "staff.invite.failed"),
    };
  }
}

/**
 * Production-hardened action alias for staff invitations.
 */
export const inviteStaffMemberAction = inviteStaff;

export type { AcceptInviteResult } from "@/features/auth/invite-flows";

/**
 * The signed-in invitee accepts (AUTH-06): `consume_invitation` binds the membership to `auth.uid()`, and only a
 * confirmed account whose email is the invited address may redeem (000071/000088). The flow lives in
 * features/auth/invite-flows.ts (05-07b); this action keeps its manifest entry.
 */
export async function acceptInvite(rawToken: string): Promise<AcceptInviteResult> {
  await markAction("staff.accept_invite");
  return acceptInviteFlow(rawToken);
}

export type InvitationActionResult =
  | { success: true; invitationId: string; expiresAt: string }
  | { success: false; error: string };
export type RevokeInvitationActionResult =
  | { success: true; invitationId: string; revokedAt: string }
  | { success: false; error: string };

/** Fixed texts for the resend/revoke refusals (05-07a reasons); never database text. */
const INVITATION_MANAGE_MESSAGES: DbErrorMessages = {
  OWNER_REQUIRED: "Only a clinic owner can manage an owner or admin invitation.",
  INVITATION_NOT_FOUND: "Invitation not found.",
  INVITATION_NOT_PENDING: "This invitation is no longer pending.",
  NOT_FOUND: "Invitation not found.",
  FORBIDDEN: "You do not have permission to manage invitations.",
  CONFLICT: "This invitation is no longer pending.",
  INPUT_INVALID: "Invalid invitation.",
  INTERNAL: "Unable to update the invitation. Please try again.",
};

const invitationIdSchema = z.object({ invitationId: z.string().guid("Invalid invitation.") });

type InvitationRpc = (
  name: "resend_invitation" | "revoke_invitation",
  args: { p_invitation_id: string },
) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;

async function manageInvitation(
  fn: "resend_invitation" | "revoke_invitation",
  input: { invitationId: string },
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  // 09D-01a (ruling R-S): invitation management is on the closed list of sensitive actions.
  const resolved = await resolveServiceContext("staff:invite", "full", {
    sensitive: fn === "resend_invitation" ? "staff.invite.resend" : "staff.invite.revoke",
  });
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const parsed = invitationIdSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid invitation." };

  if (fn === "resend_invitation") {
    // V2-11 11-07b (D-11): re-issuing an owner/admin invitation needs recent authentication (the role read under RLS in the
    // session's clinic; `resend_invitation` repeats it in the database).
    const { data: invitation } = await resolved.ctx.db
      .from("invitations")
      .select("roles")
      .eq("id", parsed.data.invitationId)
      .eq("tenant_id", resolved.ctx.tenantId)
      .maybeSingle();
    // CLQ-19: an invitation that grants owner or admin among its roles.
    if (hasAnyRole(parseRoleSet((invitation as { roles?: unknown } | null)?.roles) ?? [], ["owner", "admin"])) {
      const recent = await requireRecentAuth("staff.invite.resend", "sensitive");
      if (!recent.ok) return { ok: false, error: recent.error };
    }
    const limit = await enforce(resolved.ctx.db, "invite.tenant");
    if (!limit.ok) return { ok: false, error: INVITE_RATE_LIMITED_MESSAGE };
  }

  // The RPC re-derives the clinic from the invitation row and binds it to the active clinic (05-07a); the session's
  // role there must hold staff:invite, and owner/admin invitations need an owner. A resend mints nothing here: it bumps
  // token_version (the old link is dead) and enqueues one email.invite job for the new version.
  const { data, error } = await (resolved.ctx.db.rpc as unknown as InvitationRpc)(fn, {
    p_invitation_id: parsed.data.invitationId,
  });
  if (error) {
    if (error.message === "RECENT_AUTH_REQUIRED") return { ok: false, error: await recentAuthRefusalAfterDb("staff.invite.resend") };
    if (error.code === "42501" && error.message === "OWNER_REQUIRED") {
      return { ok: false, error: INVITATION_MANAGE_MESSAGES.OWNER_REQUIRED as string };
    }
    const mapped = mapDbError(error, INVITATION_MANAGE_MESSAGES);
    if (mapped.code === "INTERNAL") {
      log.error({ event: "staff.invitation_manage.failed", action: logWord(fn), code: errorTag(error), requestId: await getRequestId() });
    }
    return { ok: false, error: mapped.message };
  }
  if (data === null || typeof data !== "object") return { ok: false, error: INVITATION_MANAGE_MESSAGES.INTERNAL as string };
  return { ok: true, data: data as Record<string, unknown> };
}

/** AUTH-06 (05-07b): sends the invitation again with a new link (the previous link stops working at once). */
export async function resendInvite(input: { invitationId: string }): Promise<InvitationActionResult> {
  await markAction("staff.resend_invite");
  const result = await manageInvitation("resend_invitation", input);
  if (!result.ok) return { success: false, error: result.error };
  const { id, expires_at: expiresAt } = result.data;
  if (typeof id !== "string" || typeof expiresAt !== "string") {
    return { success: false, error: INVITATION_MANAGE_MESSAGES.INTERNAL as string };
  }
  return { success: true, invitationId: id, expiresAt };
}

/** AUTH-06 (05-07b): withdraws a pending invitation (its link stops working at once). */
export async function revokeInvite(input: { invitationId: string }): Promise<RevokeInvitationActionResult> {
  await markAction("staff.revoke_invite");
  const result = await manageInvitation("revoke_invitation", input);
  if (!result.ok) return { success: false, error: result.error };
  const { id, revoked_at: revokedAt } = result.data;
  if (typeof id !== "string" || typeof revokedAt !== "string") {
    return { success: false, error: INVITATION_MANAGE_MESSAGES.INTERNAL as string };
  }
  return { success: true, invitationId: id, revokedAt };
}

export type { RemoveStaffResult, TenantDoctorInfo, TenantStaffInfo } from "./service";

export type RemoveStaffActionResult = { success: true; result: RemoveStaffResult } | { success: false; error: string };

/**
 * AUTH-05 (V2-05 05-05): removes a staff member of the caller's active clinic. Authenticates and checks staff:invite
 * before reading the input; the clinic and the actor come only from the session (the RPC re-derives the clinic from the
 * target row and binds it to the active clinic). Backend only: the staff UI and journey J-A6 are V2-11's (R-31).
 */
export async function removeStaff(input: { membershipId: string; reason: string }): Promise<RemoveStaffActionResult> {
  await markAction("staff.remove_staff");
  let resolved = await resolveServiceContext("staff:invite", "full", { sensitive: "staff.remove" });
  if (!resolved.ok && resolved.reason === "locked") {
    // V2-05 05-12 (IND L-5): the OWNER of a locked or onboarding clinic may still remove staff, so a dismissed member
    // does not regain access on renewal. `remove_member` enforces the same rule (owner only, same checks, audited).
    const billing = await resolveServiceContext("staff:invite", "billing", { sensitive: "staff.remove" });
    if (billing.ok && hasRole(billing.ctx.roles, "owner")) resolved = billing;
  }
  if (!resolved.ok) return { success: false, error: resolved.error };

  const parsed = removeStaffSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid input." };
  }
  // V2-11 11-07 (D-11, review L-2): removing an owner or an admin needs recent authentication (the target's role read under RLS
  // in the session's clinic; `remove_member` repeats the check in the database, migration 000175).
  if (await staffService.targetIsOwnerOrAdmin(resolved.ctx, parsed.data.membershipId)) {
    const recent = await requireRecentAuth("staff.remove", "sensitive");
    if (!recent.ok) return { success: false, error: recent.error };
  }

  const removed = await staffService.removeStaff(resolved.ctx, parsed.data);
  if (!removed.ok) {
    if (removed.error.reason === "RECENT_AUTH_REQUIRED") return { success: false, error: await recentAuthRefusalAfterDb("staff.remove") };
    return { success: false, error: removed.error.message };
  }
  // V2-09d: memberships changed: this device's session context is read again (the removed member's own device keeps
  // navigation for at most the cookie's 5 minutes; RLS refuses their data at once).
  await forgetSessionContext();
  return { success: true, result: removed.value };
}

// The acting tenant comes only from the session (ADR-0005 D1). A caller without a membership gets an empty
// directory, as before.
export async function getTenantDoctorDirectory(): Promise<TenantDoctorInfo[]> {
  await markAction("staff.get_tenant_doctor_directory");
  const resolved = await resolveServiceContext();
  if (!resolved.ok) return [];
  return staffService.getTenantDoctorDirectory(resolved.ctx);
}

export async function getTenantStaffDirectory(): Promise<TenantStaffInfo[]> {
  await markAction("staff.get_tenant_staff_directory");
  const resolved = await resolveServiceContext();
  if (!resolved.ok) return [];
  return staffService.getTenantStaffDirectory(resolved.ctx);
}

export async function getTenantDoctorMap(): Promise<Record<string, string>> {
  await markAction("staff.get_tenant_doctor_map");
  const resolved = await resolveServiceContext();
  if (!resolved.ok) return {};
  return staffService.getTenantDoctorMap(resolved.ctx);
}

// ---------------------------------------------------------------------------------------------------------------------
// V2-11 11-03: suspend, reactivate, owner transfer (migration 000173; D-6, D-7). Confirm-class commands: one request id per submit, the
// answer applied by the Team page. Each authenticates, checks staff:invite (transfer: the owner role) with the fresh-membership checks of a
// sensitive action, before reading any input; the clinic is the session's.
// ---------------------------------------------------------------------------------------------------------------------

/**
 * V2-11 11-07b (D-11, as removal): suspending or reactivating an owner or an admin needs recent authentication. The database is the
 * gate here (`suspend_member` / `reactivate_member` call `private.assert_recent_auth` after locking the target, migration 000175;
 * the refusal rolls the whole command back, its claim included): an app-side pre-read of the target's role would add a round trip
 * to every suspension (the `save.O.suspend` lane row's ceiling is 5 calls). The refusal gets the dialog's step from the app rule
 * (`recentAuthRefusalAfterDb`).
 */
async function withDbRecentAuthRefusal<T>(result: Result<T>, action: "staff.suspend" | "staff.reactivate"): Promise<Result<T>> {
  if (result.ok || result.error.reason !== "RECENT_AUTH_REQUIRED") return result;
  return { ok: false, error: appError("FORBIDDEN", { message: await recentAuthRefusalAfterDb(action), reason: "RECENT_AUTH_REQUIRED" }) };
}

export async function suspendStaffAction(
  input: { membershipId: string },
  clientRequestId: string,
): Promise<Result<staffService.MemberStatusValue>> {
  await markAction("staff.suspend_staff");
  const resolved = await resolveServiceContext("staff:invite", "full", { sensitive: "staff.suspend" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  // The caller's own membership is unchanged (nobody suspends themself): no session-context reset, so the answer carries no page refresh (09E R-11).
  return withDbRecentAuthRefusal(await staffService.suspendStaff(resolved.ctx, input?.membershipId, clientRequestId), "staff.suspend");
}

export async function reactivateStaffAction(
  input: { membershipId: string },
  clientRequestId: string,
): Promise<Result<staffService.MemberStatusValue>> {
  await markAction("staff.reactivate_staff");
  const resolved = await resolveServiceContext("staff:invite", "full", { sensitive: "staff.reactivate" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  // The caller's own membership is unchanged (nobody suspends themself): no session-context reset, so the answer carries no page refresh (09E R-11).
  return withDbRecentAuthRefusal(await staffService.reactivateStaff(resolved.ctx, input?.membershipId, clientRequestId), "staff.reactivate");
}

/** D-7: owner only (the service and the database both refuse anyone else); recent authentication at the most-sensitive level (11-04). */
export async function transferOwnershipAction(
  input: { membershipId: string; stepDown: boolean },
  clientRequestId: string,
): Promise<Result<staffService.TransferOwnershipValue>> {
  await markAction("staff.transfer_ownership");
  const resolved = await resolveServiceContext("staff:invite", "full", { sensitive: "staff.owner_transfer" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  // D-11 (11-04): recent authentication at the most-sensitive level, before any input is used.
  const recent = await requireRecentAuth("staff.owner_transfer", "most-sensitive");
  if (!recent.ok) return { ok: false, error: appError(recent.reason === "UNAVAILABLE" ? "DEPENDENCY_FAILED" : recent.reason === "UNAUTHENTICATED" ? "UNAUTHENTICATED" : "FORBIDDEN", { message: recent.error, reason: recent.reason }) };
  const result = await staffService.transferOwnership(resolved.ctx, input ?? ({} as never), clientRequestId);
  if (!result.ok && result.error.reason === "RECENT_AUTH_REQUIRED") {
    return { ok: false, error: appError("FORBIDDEN", { message: await recentAuthRefusalAfterDb("staff.owner_transfer"), reason: "RECENT_AUTH_REQUIRED" }) };
  }
  // The caller's own role may have changed (step down): this device's session context is read again.
  if (result.ok) await forgetSessionContext();
  return result;
}

/** V2-11 11-03: the Team page read again (after a new invitation: its expiry comes from the database). staff:invite; the clinic is the session's. */
export async function reloadTeamPageAction(): Promise<Result<staffService.TeamPageValue>> {
  await markAction("staff.reload_team_page");
  const resolved = await resolveServiceContext("staff:invite");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  return staffService.readTeamPage(resolved.ctx);
}

/**
 * CLQ-19 (D4, D6, D8): the role editor. Owner or admin (staff:invite) of the session's clinic, with the sensitive-action checks
 * (`staff.roles_set`: live session, fresh membership and role from the database); the clinic is the session's, never input.
 * No recent-authentication step (PO 2026-12-11, D4 point 2 rejected). `set_member_roles` decides under the per-clinic lock:
 * never owner (OWNER_VIA_TRANSFER), at least one role, STALE_ROLES when `expectedRoles` is not the stored set, and the last
 * admin cannot drop their own admin role (LAST_ADMIN). The answer carries `futureVisits` for the D6 warning.
 */
export async function setMemberRoles(
  input: SetMemberRolesInput,
  clientRequestId: string,
): Promise<Result<staffService.SetMemberRolesValue>> {
  await markAction("staff.set_member_roles");
  const resolved = await resolveServiceContext("staff:invite", "full", { sensitive: "staff.roles_set" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await staffService.updateMemberRoles(resolved.ctx, input, clientRequestId);
  // D7: the caller's own roles changed: this device's session context is read again at once (others catch up within 5 minutes).
  if (result.ok && result.value.changed && result.value.userId === resolved.ctx.userId) await forgetSessionContext();
  return result;
}
