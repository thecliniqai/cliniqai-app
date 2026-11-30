"use client";

import React, { useState } from "react";
import { UserPlus } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge, type BadgeColor } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/components/ui/toast";
import { reactivateStaffAction, reloadTeamPageAction, removeStaff, resendInvite, revokeInvite, suspendStaffAction, transferOwnershipAction } from "@/features/staff/actions";
import { updateStaffMember } from "@/features/settings/actions";
import type { TeamInvitation, TeamMember, TeamPage } from "@/features/staff/schema";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { useConfirmedCommand } from "@/lib/query/mutations";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { InviteSheet } from "./invite-sheet";

type Role = TeamMember["role"];

export const ROLE_LABEL: Record<Role, string> = {
  owner: "Owner",
  admin: "Admin",
  doctor: "Doctor",
  nurse: "Nurse",
  receptionist: "Receptionist",
};
const ROLE_COLOR: Record<Role, BadgeColor> = { owner: "primary", admin: "primary", doctor: "info", nurse: "success", receptionist: "warning" };

const OWNER_ADMIN = new Set<Role>(["owner", "admin"]);

/** Owners manage everyone; an admin manages every member who is not an owner or an admin (the database rule, 000087 / 000173). */
function canManage(viewer: Role, target: Role): boolean {
  return viewer === "owner" || !OWNER_ADMIN.has(target);
}

type Pending =
  | { kind: "suspend" | "reactivate" | "remove" | "transfer" | "role"; member: TeamMember }
  | null;

/**
 * The Team settings page (V2-11 11-03; AUTH-05 UI, AUTH-06 UI; D-6, D-7). One `team_page` read on the server; every change is a confirm-class
 * command whose answer is applied here (no re-read): suspend, reactivate, remove, change role, make owner; invitations resend (a new link) and
 * revoke. A new invitation re-reads the page (the invitation's expiry comes from the database).
 */
export function TeamView({ initial }: { initial: TeamPage }) {
  const timeZone = useClinicTimeZone();
  const [members, setMembers] = useState<TeamMember[]>(initial.members);
  const [invitations, setInvitations] = useState<TeamInvitation[]>(initial.invitations);
  const [viewerRole, setViewerRole] = useState<Role>(initial.me.role);
  const [pending, setPending] = useState<Pending>(null);
  const [inviteOpen, setInviteOpen] = useState(false);

  const patchMember = (id: string, patch: Partial<TeamMember>) => setMembers((list) => list.map((m) => (m.id === id ? { ...m, ...patch } : m)));
  const active = members.filter((m) => m.status === "active");

  return (
    <div className="flex flex-col gap-6" data-team-view="">
      <div className="flex flex-col gap-3 border-b border-border pb-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-title-1 text-fg">Team</h1>
          <p className="text-body-sm text-fg-muted">
            {active.length} active {active.length === 1 ? "member" : "members"}. Invite staff, change roles, suspend or remove access.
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
                  <p className="flex flex-wrap items-center gap-1.5 text-body-sm text-fg-muted">
                    <Badge color={ROLE_COLOR[m.role]} size="sm">
                      {ROLE_LABEL[m.role]}
                    </Badge>
                    {m.status === "suspended" && (
                      <Badge color="gray" size="sm">
                        Suspended
                      </Badge>
                    )}
                    {m.email && <span className="break-all">{m.email}</span>}
                  </p>
                  <p className="text-body-sm text-fg-muted">
                    Last sign-in: {m.last_sign_in_at ? clinicDateText(m.last_sign_in_at, timeZone) : "never"}
                  </p>
                </div>
                {!m.is_me && canManage(viewerRole, m.role) && (
                  <div className="flex flex-wrap gap-2">
                    {m.status === "active" && (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "role", member: m })}>
                        Change role<span className="sr-only"> of {m.full_name || m.email}</span>
                      </Button>
                    )}
                    {viewerRole === "owner" && m.role === "admin" && m.status === "active" && (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "transfer", member: m })}>
                        Make owner<span className="sr-only"> {m.full_name || m.email}</span>
                      </Button>
                    )}
                    {m.status === "active" ? (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "suspend", member: m })}>
                        Suspend<span className="sr-only"> {m.full_name || m.email}</span>
                      </Button>
                    ) : (
                      <Button variant="secondary" size="sm" onClick={() => setPending({ kind: "reactivate", member: m })}>
                        Reactivate<span className="sr-only"> {m.full_name || m.email}</span>
                      </Button>
                    )}
                    <Button variant="danger-quiet" size="sm" onClick={() => setPending({ kind: "remove", member: m })}>
                      Remove<span className="sr-only"> {m.full_name || m.email}</span>
                    </Button>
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
                canManage={canManage(viewerRole, inv.role)}
                timeZone={timeZone}
                onResent={(expiresAt) => setInvitations((list) => list.map((i) => (i.id === inv.id ? { ...i, expires_at: expiresAt, expired: false } : i)))}
                onRevoked={() => setInvitations((list) => list.filter((i) => i.id !== inv.id))}
              />
            ))}
          </ul>
        )}
      </section>

      <InviteSheet open={inviteOpen} onOpenChange={setInviteOpen} canInviteAdmin={viewerRole === "owner"} onInvited={async () => {
          const fresh = await reloadTeamPageAction();
          if (fresh.ok) {
            setMembers(fresh.value.members);
            setInvitations(fresh.value.invitations);
          }
        }} />

      <StatusDialog
        pending={pending?.kind === "suspend" || pending?.kind === "reactivate" ? (pending as { kind: "suspend" | "reactivate"; member: TeamMember }) : null}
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
        onClose={() => setPending(null)}
        onDone={(id, callerRole) => {
          setMembers((list) => list.map((m) => (m.id === id ? { ...m, role: "owner" } : m.is_me ? { ...m, role: callerRole } : m)));
          setViewerRole(callerRole);
          setPending(null);
        }}
      />
      <RoleDialog
        member={pending?.kind === "role" ? pending.member : null}
        viewerRole={viewerRole}
        onClose={() => setPending(null)}
        onDone={(id, role, fullName) => {
          patchMember(id, { role, full_name: fullName });
          setPending(null);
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
  invitation: TeamInvitation;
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
          <p className="flex flex-wrap items-center gap-1.5 text-body-sm text-fg-muted">
            <Badge color={ROLE_COLOR[invitation.role]} size="sm">
              {ROLE_LABEL[invitation.role]}
            </Badge>
            <span data-invitation-expiry="">
              {invitation.expired ? "Expired" : `Expires ${clinicDateText(invitation.expires_at, timeZone)}`}
            </span>
          </p>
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

function memberName(m: TeamMember): string {
  return m.full_name || m.email || "this staff member";
}

function StatusDialog({
  pending,
  onClose,
  onDone,
}: {
  pending: { kind: "suspend" | "reactivate"; member: TeamMember } | null;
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
                : `${memberName(pending.member)} can sign in to this clinic again with the same role.`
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

function RemoveDialog({ member, onClose, onDone }: { member: TeamMember | null; onClose: () => void; onDone: (id: string) => void }) {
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
  onClose,
  onDone,
}: {
  member: TeamMember | null;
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
  viewerRole,
  onClose,
  onDone,
}: {
  member: TeamMember | null;
  viewerRole: Role;
  onClose: () => void;
  onDone: (id: string, role: Role, fullName: string) => void;
}) {
  return (
    <Dialog open={member !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-role-dialog="">
        {member && <RoleForm key={member.id} member={member} viewerRole={viewerRole} onClose={onClose} onDone={onDone} />}
      </DialogContent>
    </Dialog>
  );
}

function RoleForm({
  member,
  viewerRole,
  onClose,
  onDone,
}: {
  member: TeamMember;
  viewerRole: Role;
  onClose: () => void;
  onDone: (id: string, role: Role, fullName: string) => void;
}) {
  const [role, setRole] = useState<Role>(member.role);
  const [fullName, setFullName] = useState(member.full_name ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { guarded, dialog: reauthDialog } = useRecentAuth();
  // Owner and admin are granted only by an owner (P0-02); ownership itself moves through "Make owner".
  const choices: Role[] = viewerRole === "owner" ? ["admin", "doctor", "nurse", "receptionist"] : ["doctor", "nurse", "receptionist"];
  if (!choices.includes(member.role)) choices.unshift(member.role);
  const submit = async () => {
    setBusy(true);
    try {
      // D-11 (11-04): an admin grant asks for recent authentication (the dialog, then the same save once more).
      const res = await guarded(() =>
        updateStaffMember({
          membership_id: member.id,
          full_name: fullName.trim(),
          phone: member.phone,
          role,
          default_specialty: member.default_specialty ?? "general_physician",
        }),
      );
      if (res.success) {
        onDone(member.id, role, fullName.trim());
        notify.success("Saved.");
      } else setError(res.error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Change role</DialogTitle>
        <DialogDescription>{`What ${memberName(member)} can see and do in this clinic.`}</DialogDescription>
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
          <Field label="Name" htmlFor="role-name" required>
            <Input id="role-name" value={fullName} onChange={(e) => setFullName(e.target.value)} maxLength={120} />
          </Field>
          <Field label="Role" htmlFor="role-select" required>
            <NativeSelect id="role-select" value={role} onChange={(e) => setRole(e.target.value as Role)}>
              {choices.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </NativeSelect>
          </Field>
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
      {reauthDialog}
    </>
  );
}
