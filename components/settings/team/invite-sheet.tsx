"use client";

import React, { useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader } from "@/components/ui/sheet";
import { notify } from "@/components/ui/toast";
import { inviteStaff } from "@/features/staff/actions";
import { inviteNotice } from "@/components/staff/invite-notice";
import { useRecentAuth } from "@/components/auth/reauth-dialog";

/**
 * Invite staff (V2-11 11-03, AUTH-06 UI): email and role; `invite_staff` dedupes a pending invitation and enqueues the email in the same transaction
 * (no token exists until the email is sent). Owners may invite an admin (P0-02); the server and the database enforce it too.
 * D-11 (11-07b): an admin invitation asks for recent authentication (the re-auth dialog proves it and the invite is sent once more).
 */
export function InviteSheet({
  open,
  onOpenChange,
  canInviteAdmin,
  onInvited,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canInviteAdmin: boolean;
  onInvited: () => Promise<void> | void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("doctor");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { guarded, dialog: reauthDialog } = useRecentAuth();

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await guarded(() => inviteStaff({ email: email.trim(), role }));
      if (res.success) {
        notify.success(inviteNotice(email.trim(), res));
        setEmail("");
        await onInvited();
        onOpenChange(false);
      } else setError(res.error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent placement="responsive" dirty={email.length > 0 && !busy} closeLabel="Close invite" data-invite-sheet="">
        <SheetHeader title="Invite staff" description="They get an email with a link to set a password and join this clinic. The link works for 7 days." />
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <SheetBody>
            {error && (
              <Alert tone="danger" live="alert">
                {error}
              </Alert>
            )}
            <Field label="Email" htmlFor="invite-email" required>
              <Input id="invite-email" type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" />
            </Field>
            <Field label="Role" htmlFor="invite-role" required>
              <NativeSelect id="invite-role" value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="doctor">Doctor</option>
                <option value="nurse">Nurse</option>
                <option value="receptionist">Receptionist</option>
                {canInviteAdmin && <option value="admin">Admin</option>}
              </NativeSelect>
            </Field>
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={busy} disabled={email.trim().length === 0}>
              Send invitation
            </Button>
          </SheetFooter>
        </form>
        {reauthDialog}
      </SheetContent>
    </Sheet>
  );
}
