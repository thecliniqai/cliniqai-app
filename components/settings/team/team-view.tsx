"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { UserPlus } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonClassName } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/components/ui/toast";
import { reactivateStaffAction, reloadTeamPageAction, removeStaff, resendInvite, revokeInvite, setMemberRoles, suspendStaffAction, transferOwnershipAction } from "@/features/staff/actions";
import { updateStaffMember } from "@/features/settings/actions";
import type { TeamInvitation, TeamMember, TeamPage } from "@/features/staff/schema";
import type { UserRole } from "@/lib/db/types";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { useConfirmedCall, useConfirmedCommand } from "@/lib/query/mutations";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { RoleBadges } from "@/components/staff/role-badges";
import { ASSIGNABLE_ROLES, hasAnyRole, hasRole, sortRoles, type AssignableRole } from "@/lib/permissions";
import { formatRoleList } from "@/features/staff/formatters";
import { sameRoles } from "@/components/staff/roles";
import { InviteSheet } from "./invite-sheet";
import { RoleCheckboxes } from "./role-checkboxes";
import { DOCTOR_REMOVAL_NOTE, futureVisitsWarning, NAME_TOO_SHORT, roleChangeError, ROLES_REQUIRED, ROLES_TAKE_EFFECT, transferDoctorWarning } from "./role-messages";

type Role = UserRole;
type Member = TeamMember;

/** The editor's roles as the action's type (the editor never offers owner, and an owner's roles are never edited here, PO D3). */
function assignable(roles: readonly Role[]): AssignableRole[] {
  return roles.filter((r): r is AssignableRole => r !== "owner");
}
type Invitation = TeamInvitation;

/**
 * Owners manage everyone; an admin manages every member who holds neither owner nor admin (suspend, reactivate, remove: the database rule,
 * 000087 / 000173 / 000175).
 */
function canManage(viewer: readonly Role[], target: readonly Role[]): boolean {
  return hasRole(viewer, "owner") || !hasAnyRole(target, ["owner", "admin"]);
}

/**
 * CLQ-19 (PO D4): an owner or an admin edits the roles of any active member except an owner (ownership moves only through Make owner). That
 * includes the viewer's own roles; the database refuses the last admin's own Admin removal (LAST_ADMIN).
 */
function canEditRoles(viewer: readonly Role[], target: Member): boolean {
  return hasAnyRole(viewer, ["owner", "admin"]) && target.status === "active" && !hasRole(target.roles, "owner");
}

type Pending =
  | { kind: "suspend" | "reactivate" | "remove" | "transfer" | "role"; member: Member }
  | null;

/**
 * The Team settings page (V2-11 11-03; AUTH-05 UI, AUTH-06 UI; D-6, D-7). One `team_page` read on the server; every change is a confirm-class
 * command whose answer is applied here (no re-read): suspend, reactivate, remove, change roles, make owner; invitations resend (a new link) and
 * revoke. A new invitation re-reads the page (the invitation's expiry comes from the database).
 * CLQ-19: a member holds one or more roles, shown as badges in the fixed order (D10); the role editor sets the whole set (`set_member_roles`).
 */
export function TeamView({ initial }: { initial: TeamPage }) {
  const timeZone = useClinicTimeZone();
  const [members, setMembers] = useState<Member[]>(initial.members);
  const [invitations, setInvitations] = useState<Invitation[]>(initial.invitations);
  const [viewerRoles, setViewerRoles] = useState<Role[]>(initial.me.roles);
  const ownerPractises = initial.owner_practises;
  const [pending, setPending] = useState<Pending>(null);
  const [inviteOpen, setInviteOpen] = useState(false);

  const patchMember = (id: string, patch: Partial<Member>) => setMembers((list) => list.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  const active = members.filter((m) => m.status === "active");

  return (
    <div className="flex flex-col gap-6" data-team-view="">
      <div className="flex flex-col gap-3 border-b border-border pb-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-title-1 text-fg">Team</h1>
          <p className="text-body-sm text-fg-muted">
            {active.length} active {active.length === 1 ? "member" : "members"}. Invite staff, change roles, suspend or remove access. A person can hold more than one role.
          </p>
        </div>
        <Button startIcon={<UserPlus aria-hidden="true" />} onClick={() => setInviteOpen(true)}>
          Invite staff
        </Button>
      </div>

      <section aria-labelledby="team-members" className="flex flex-col gap-2">
        <h2 id="team-members" className="text-title-3 text-fg">
          Members
        </h2>
        <ul className="flex flex-col gap-2" aria-label="Members">
          {members.map((m) => (
            <li key={m.id} className="rounded-lg border border-border bg-surface p-3" data-member-row={m.id} data-member-status={m.status}>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <p className="text-body font-medium text-fg">
                    {m.full_name || m.email || "Staff member"}
                    {m.is_me ? <span className="text-fg-muted"> (you)</span> : null}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5 text-body-sm text-fg-muted">
                    <RoleBadges roles={m.roles} label={`Roles of ${m.full_name || m.email || "staff member"}`} />
                    {m.status === "suspended" && (
                      <Badge color="gray" size="sm">
                        Suspended
                      </Badge>
                    )}
                    {m.email && <span className="break-all">{m.email}</span>}
                  </div>
                  <p className="text-body-sm text-fg-muted">
                    Last sign-in: {m.last_sign_in_at ? clinicDateText(m.last_sign_in_at, timeZone) : "never"}
                  </p>
                </div>
                {(canEditRoles(viewerRoles, m) || (!m.is_me && canManage(viewerRoles, m.roles))) && (
                  <div className="flex flex-wrap gap-2">
                    {canEditRoles(viewerRoles, m) && (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "role", member: m })}>
                        Change roles<span className="sr-only"> of {m.full_name || m.email}</span>
                      </Button>
                    )}
                    {!m.is_me && viewerRoles.includes("owner") && m.roles.includes("admin") && m.status === "active" && (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "transfer", member: m })}>
                        Make owner<span className="sr-only"> {m.full_name || m.email}</span>
                      </Button>
                    )}
                    {m.is_me || !canManage(viewerRoles, m.roles) ? null : m.status === "active" ? (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "suspend", member: m })}>
                        Suspend<span className="sr-only"> {m.full_name || m.email}</span>
                      </Button>
                    ) : (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "reactivate", member: m })}>
                        Reactivate<span className="sr-only"> {m.full_name || m.email}</span>
                      </Button>
                    )}
                    {!m.is_me && canManage(viewerRoles, m.roles) && (
                      <Button variant="danger-quiet" size="sm" onClick={() => setPending({ kind: "remove", member: m })}>
                        Remove<span className="sr-only"> {m.full_name || m.email}</span>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="team-invitations" className="flex flex-col gap-2">
        <h2 id="team-invitations" className="text-title-3 text-fg">
          Pending invitations
        </h2>
        {invitations.length === 0 ? (
          <EmptyState title="No pending invitations" description="Invited staff appear here until they join." headingLevel={3} />
        ) : (
          <ul className="flex flex-col gap-2" aria-label="Pending invitations">
            {invitations.map((inv) => (
              <InvitationRow
                key={inv.id}
                invitation={inv}
                canManage={canManage(viewerRoles, inv.roles)}
                timeZone={timeZone}
                onResent={(expiresAt) => setInvitations((list) => list.map((i) => (i.id === inv.id ? { ...i, expires_at: expiresAt, expired: false } : i)))}
                onRevoked={() => setInvitations((list) => list.filter((i) => i.id !== inv.id))}
              />
            ))}
          </ul>
        )}
      </section>

      <InviteSheet open={inviteOpen} onOpenChange={setInviteOpen} canInviteAdmin={viewerRoles.includes("owner")} onInvited={async () => {
          const fresh = await reloadTeamPageAction();
          if (fresh.ok) {
            setMembers(fresh.value.members);
            setInvitations(fresh.value.invitations);
          }
        }} />

      <StatusDialog
        pending={pending?.kind === "suspend" || pending?.kind === "reactivate" ? (pending as { kind: "suspend" | "reactivate"; member: Member }) : null}
        onClose={() => setPending(null)}
        onDone={(id, status) => {
          patchMember(id, { status });
          setPending(null);
        }}
      />
      <RemoveDialog
        member={pending?.kind === "remove" ? pending.member : null}
        onClose={() => setPending(null)}
        onDone={(id) => {
          setMembers((list) => list.filter((m) => m.id !== id));
          setPending(null);
        }}
      />
      <TransferDialog
        member={pending?.kind === "transfer" ? pending.member : null}
        ownerPractises={ownerPractises}
        onClose={() => setPending(null)}
        onDone={(id, callerRole) => {
          // transfer_ownership (000199): the target becomes {owner} (an owner is never combined with other roles, PO D5/D3) and, on a
          // step-down, the caller becomes {admin}.
          const mine: Role[] = callerRole === "admin" ? ["admin"] : viewerRoles;
          setMembers((list) =>
            list.map((m) =>
              m.id === id
                ? { ...m, role: "owner", roles: ["owner"], open_visits: 0 }
                : m.is_me
                  ? { ...m, role: callerRole, roles: mine }
                  : m,
            ),
          );
          setViewerRoles(mine);
          setPending(null);
        }}
      />
      <RoleDialog
        member={pending?.kind === "role" ? pending.member : null}
        onClose={() => setPending(null)}
        onPatch={(id, patch) => {
          patchMember(id, patch);
          if (patch.roles && members.find((m) => m.id === id)?.is_me) setViewerRoles(patch.roles);
        }}
      />
    </div>
  );
}

function InvitationRow({
  invitation,
  canManage: manage,
  timeZone,
  onResent,
  onRevoked,
}: {
  invitation: Invitation;
  canManage: boolean;
  timeZone: string;
  onResent: (expiresAt: string) => void;
  onRevoked: () => void;
}) {
  const [busy, setBusy] = useState<"resend" | "revoke" | null>(null);
  // D-11 (11-07b): re-issuing an owner or admin invitation asks for recent authentication; the resend is sent once more.
  const { guarded, dialog: reauthDialog } = useRecentAuth();
  const run = async (kind: "resend" | "revoke") => {
    setBusy(kind);
    try {
      if (kind === "resend") {
        const res = await guarded(() => resendInvite({ invitationId: invitation.id }));
        if (res.success) {
          onResent(res.expiresAt);
          notify.success(`A new invitation link was sent to ${invitation.invited_address}. The previous link no longer works.`);
        } else notify.error(res.error);
      } else {
        const res = await revokeInvite({ invitationId: invitation.id });
        if (res.success) {
          onRevoked();
          notify.success(`The invitation for ${invitation.invited_address} was revoked.`);
        } else notify.error(res.error);
      }
    } finally {
      setBusy(null);
    }
  };
  return (
    <li className="rounded-lg border border-border bg-surface p-3" data-invitation-row={invitation.id}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="break-all text-body font-medium text-fg">{invitation.invited_address}</p>
          <div className="flex flex-wrap items-center gap-1.5 text-body-sm text-fg-muted">
            <RoleBadges roles={invitation.roles} label={`Roles offered to ${invitation.invited_address}`} />
            <span data-invitation-expiry="">
              {invitation.expired ? "Expired" : `Expires ${clinicDateText(invitation.expires_at, timeZone)}`}
            </span>
          </div>
        </div>
        {manage && (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" loading={busy === "resend"} disabled={busy !== null} onClick={() => void run("resend")} requiresNetwork>
              Resend<span className="sr-only"> invitation to {invitation.invited_address}</span>
            </Button>
            <Button variant="danger-quiet" size="sm" loading={busy === "revoke"} disabled={busy !== null} onClick={() => void run("revoke")} requiresNetwork>
              Revoke<span className="sr-only"> invitation to {invitation.invited_address}</span>
            </Button>
          </div>
        )}
      </div>
      {reauthDialog}
    </li>
  );
}

function memberName(m: Member): string {
  return m.full_name || m.email || "this staff member";
}

function StatusDialog({
  pending,
  onClose,
  onDone,
}: {
  pending: { kind: "suspend" | "reactivate"; member: Member } | null;
  onClose: () => void;
  onDone: (id: string, status: "active" | "suspended") => void;
}) {
  const [error, setError] = useState<string | null>(null);
  // D-11 (11-07b): suspending or reactivating an owner or an admin asks for recent authentication; the same request is sent once more.
  const { guarded, dialog: reauthDialog } = useRecentAuth();
  const command = useConfirmedCommand<{ kind: "suspend" | "reactivate"; membershipId: string }, { membershipId: string; status: "active" | "suspended" }>({
    call: (vars, id) => guarded(() => (vars.kind === "suspend" ? suspendStaffAction : reactivateStaffAction)({ membershipId: vars.membershipId }, id)),
    keyOf: (vars) => `${vars.kind}:${vars.membershipId}`,
    onValue: (value) => {
      setError(null);
      onDone(value.membershipId, value.status);
      notify.success(value.status === "suspended" ? "Access suspended." : "Access restored.");
    },
    onFailure: (e) => setError(e.message),
  });
  const suspend = pending?.kind === "suspend";
  return (
    <Dialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) {
          setError(null);
          onClose();
        }
      }}
    >
      <DialogContent data-status-dialog="">
        <DialogHeader>
          <DialogTitle>{suspend ? "Suspend access?" : "Restore access?"}</DialogTitle>
          <DialogDescription>
            {pending
              ? suspend
                ? `${memberName(pending.member)} is signed out and can no longer open this clinic. Their records stay. You can restore access later.`
                : `${memberName(pending.member)} can sign in to this clinic again with the same roles.`
              : null}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {error && (
            <Alert tone="danger" live="alert">
              {error}
            </Alert>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={suspend ? "danger" : "primary"}
            loading={command.pending}
            onClick={() => pending && void command.run({ kind: pending.kind, membershipId: pending.member.id })}
          >
            {suspend ? "Suspend" : "Reactivate"}
          </Button>
        </DialogFooter>
        {reauthDialog}
      </DialogContent>
    </Dialog>
  );
}

function RemoveDialog({ member, onClose, onDone }: { member: Member | null; onClose: () => void; onDone: (id: string) => void }) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // D-11 (11-07, review L-2): removing an owner or an admin asks for recent authentication; the dialog proves it and retries once.
  const { guarded, dialog: reauthDialog } = useRecentAuth();
  const trimmed = reason.trim();
  const submit = async () => {
    if (!member || trimmed.length === 0) return;
    setBusy(true);
    try {
      const res = await guarded(() => removeStaff({ membershipId: member.id, reason: trimmed }));
      if (res.success) {
        setReason("");
        setError(null);
        onDone(member.id);
        notify.success("Staff member removed. Their sessions, API keys and pending invitations were ended.");
      } else setError(res.error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={member !== null}
      onOpenChange={(open) => {
        if (!open) {
          setReason("");
          setError(null);
          onClose();
        }
      }}
    >
      <DialogContent data-remove-dialog="">
        <DialogHeader>
          <DialogTitle>Remove staff member?</DialogTitle>
          <DialogDescription>
            {member ? `${memberName(member)} loses access to this clinic. Their records stay. To bring them back, invite them again.` : null}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            {error && (
              <Alert tone="danger" live="alert">
                {error}
              </Alert>
            )}
            <Field label="Reason" htmlFor="remove-reason" required hint="Kept in the clinic's audit log.">
              <Textarea id="remove-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" disabled={trimmed.length === 0} loading={busy}>
              Remove
            </Button>
          </DialogFooter>
        </form>
        {reauthDialog}
      </DialogContent>
    </Dialog>
  );
}

function TransferDialog({
  member,
  ownerPractises,
  onClose,
  onDone,
}: {
  member: Member | null;
  /** The clinic's "owner is a practising doctor" setting: an owner is listed as a doctor only when it is on. */
  ownerPractises: boolean;
  onClose: () => void;
  onDone: (id: string, callerRole: "owner" | "admin") => void;
}) {
  const [stepDown, setStepDown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // D-11 (11-04): the server asks for recent authentication; the dialog proves it and the same request is sent once more.
  const { guarded, dialog: reauthDialog } = useRecentAuth();
  const command = useConfirmedCommand<{ membershipId: string; stepDown: boolean }, { membershipId: string; callerRole: "owner" | "admin" }>({
    call: (vars, id) => guarded(() => transferOwnershipAction(vars, id)),
    keyOf: (vars) => `${vars.membershipId}:${vars.stepDown}`,
    onValue: (value) => {
      setError(null);
      setStepDown(false);
      onDone(value.membershipId, value.callerRole);
      notify.success(value.callerRole === "admin" ? "Ownership transferred. You are now an admin." : "They are now an owner of the clinic.");
    },
    onFailure: (e) => setError(e.message),
  });
  return (
    <Dialog
      open={member !== null}
      onOpenChange={(open) => {
        if (!open) {
          setError(null);
          setStepDown(false);
          onClose();
        }
      }}
    >
      <DialogContent data-transfer-dialog="">
        <DialogHeader>
          <DialogTitle>Make owner?</DialogTitle>
          <DialogDescription>
            {member ? `${memberName(member)} gets full control of the clinic, including billing, staff and ownership.` : null}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          {error && (
            <Alert tone="danger" live="alert">
              {error}
            </Alert>
          )}
          {member && hasRole(member.roles, "doctor") && (
            <div data-transfer-doctor-note="">
              {ownerPractises ? (
                <Alert tone="info" live="status">
                  {`An owner holds only the Owner role. ${memberName(member)} stays listed as a doctor because the clinic's "owner is a practising doctor" setting is on.`}
                </Alert>
              ) : (
                <Alert tone="warning" live="status" title="They stop being listed as a doctor">
                  <span data-transfer-open-visits={member.open_visits}>{transferDoctorWarning(memberName(member), member.open_visits)}</span>
                </Alert>
              )}
            </div>
          )}
          <Checkbox label="Step down to admin after the transfer" checked={stepDown} onCheckedChange={(v) => setStepDown(v === true)} />
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="danger" loading={command.pending} onClick={() => member && void command.run({ membershipId: member.id, stepDown })}>
            Make owner
          </Button>
        </DialogFooter>
        {reauthDialog}
      </DialogContent>
    </Dialog>
  );
}


function RoleDialog({
  member,
  onClose,
  onPatch,
}: {
  member: Member | null;
  onClose: () => void;
  onPatch: (id: string, patch: Partial<Member>) => void;
}) {
  return (
    <Dialog open={member !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-role-dialog="">
        {member && <RoleForm key={member.id} member={member} onClose={onClose} onPatch={onPatch} />}
      </DialogContent>
    </Dialog>
  );
}

/**
 * CLQ-19 role editor (PO D4, D6, D7): the whole role set as checkboxes (admin, doctor, nurse, receptionist; never owner), at least one. The save
 * sends the set this dialog opened with as `expectedRoles` (optimistic concurrency): when another device changed the roles meanwhile the database
 * answers STALE_ROLES, the dialog shows the current set and the person saves again. Removing Doctor from someone with upcoming bookings keeps the
 * dialog open on a warning with their count (D6). The name is still edited here (`updateStaffMember`, name only; it carries no role).
 */
function RoleForm({ member, onClose, onPatch }: { member: Member; onClose: () => void; onPatch: (id: string, patch: Partial<Member>) => void }) {
  const router = useRouter();
  const [expected, setExpected] = useState<Role[]>(member.roles);
  const [roles, setRoles] = useState<Role[]>(member.roles);
  const [fullName, setFullName] = useState(member.full_name ?? "");
  const [savedName, setSavedName] = useState(member.full_name ?? "");
  const [error, setError] = useState<string | null>(null);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [futureVisits, setFutureVisits] = useState<number | null>(null);
  const firstBox = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const leaveTeam = useRef(false);
  const confirmed = useConfirmedCall();
  const name = memberName(member);
  const removingDoctor = expected.includes("doctor") && !roles.includes("doctor");

  useEffect(() => {
    if (futureVisits !== null) doneRef.current?.focus();
  }, [futureVisits]);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const finish = (selfLostTeam: boolean) => {
    onClose();
    // An admin who removed their own Admin role no longer manages staff: leave the Team page (the server refuses it from now on).
    if (selfLostTeam) router.push("/today");
  };

  const submit = async () => {
    if (roles.length === 0) {
      setRolesError(ROLES_REQUIRED);
      firstBox.current?.focus();
      return;
    }
    setRolesError(null);
    setError(null);
    setBusy(true);
    try {
      const trimmed = fullName.trim();
      if (trimmed !== savedName.trim()) {
        // The name only: updateStaffMember carries no role (CLQ-19); roles change only through setMemberRoles below.
        const res = await updateStaffMember({
          membership_id: member.id,
          full_name: trimmed,
          phone: member.phone,
          default_specialty: member.default_specialty ?? "general_physician",
        });
        if (!res.success) {
          setError(res.error);
          return;
        }
        setSavedName(trimmed);
        onPatch(member.id, { full_name: trimmed });
      }
      if (sameRoles(roles, expected)) {
        notify.success("Saved.");
        finish(false);
        return;
      }
      // One client request id per save (a retry of the same save reuses it; set_member_roles is idempotent on it).
      const answer = await confirmed.run((clientRequestId) => setMemberRoles({ membershipId: member.id, roles: assignable(roles), expectedRoles: assignable(expected) }, clientRequestId));
      if (!answer.ok) {
        const code = answer.error.reason ?? answer.error.code;
        if (code === "STALE_ROLES") {
          // Another device changed the roles: show the set the database holds now, and save against it next time.
          const fresh = await reloadTeamPageAction();
          const now = fresh.ok ? (fresh.value.members as Member[]).find((m) => m.id === member.id) : undefined;
          if (now) {
            const current = now.roles;
            setExpected(current);
            setRoles(current);
            onPatch(member.id, { role: now.role, roles: current });
          }
        }
        setError(roleChangeError(code, answer.error.message));
        return;
      }
      const res = answer.value;
      const saved = sortRoles(res.roles);
      setExpected(saved);
      setRoles(saved);
      onPatch(member.id, { role: saved[0] ?? member.role, roles: saved });
      leaveTeam.current = member.is_me && res.removed.includes("admin");
      if (res.removed.includes("doctor") && res.futureVisits > 0) {
        setFutureVisits(res.futureVisits);
        return;
      }
      notify.success(`Saved. ${name} is now ${formatRoleList(saved)}.`);
      finish(leaveTeam.current);
    } finally {
      setBusy(false);
    }
  };

  if (futureVisits !== null) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>Roles saved</DialogTitle>
          <DialogDescription>{`${name} is now ${formatRoleList(roles)}.`}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Alert tone="warning" live="status" title="Upcoming appointments">
            <span data-future-visits={futureVisits}>{futureVisitsWarning(futureVisits, name)}</span>
          </Alert>
        </DialogBody>
        <DialogFooter>
          <Link href="/schedule" className={buttonClassName({ variant: "secondary", size: "md" })} onClick={onClose}>
            Open Schedule
          </Link>
          <Button ref={doneRef} type="button" onClick={() => finish(leaveTeam.current)}>
            Done
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Change roles</DialogTitle>
        <DialogDescription>{`What ${name} can see and do in this clinic. Choose every role they need.`}</DialogDescription>
      </DialogHeader>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <DialogBody className="flex flex-col gap-4">
          {error && (
            <div ref={errorRef} tabIndex={-1} className="outline-none" data-role-error="">
              <Alert tone="danger" live="alert">
                {error}
              </Alert>
            </div>
          )}
          <Field label="Name" htmlFor="role-name" required error={fullName.trim().length < 2 ? NAME_TOO_SHORT : undefined}>
            <Input id="role-name" value={fullName} onChange={(e) => setFullName(e.target.value)} maxLength={120} />
          </Field>
          <RoleCheckboxes
            idPrefix="member-roles"
            options={ASSIGNABLE_ROLES}
            value={roles}
            onChange={(next) => {
              setRoles(next);
              if (next.length > 0) setRolesError(null);
            }}
            error={rolesError}
            firstRef={firstBox}
            hint={ROLES_TAKE_EFFECT}
          />
          {removingDoctor && (
            <div data-doctor-removal="">
              <Alert tone="warning" live="status">
                {DOCTOR_REMOVAL_NOTE}
              </Alert>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={fullName.trim().length < 2}>
            Save
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
