"use client";

import React, { useState } from "react";
import { KeyRound, LogOut, Mail, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { notify } from "@/components/ui/toast";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import {
  confirmEmailChangeAction,
  requestEmailChangeAction,
  startTotpEnrolmentAction,
  unenrolTotpAction,
  verifyTotpEnrolmentAction,
} from "@/features/auth/security-actions";
import type { SecurityPageData } from "@/features/auth/security";
import { hardSignOut } from "@/lib/auth/hard-sign-out";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { noteAppError } from "@/lib/pwa/skew";

/**
 * V2-11 11-04: Profile > Security (AUTH_REDESIGN §3.6, §3.7, §4.6). Every change is a server action that answers with the new
 * state; nothing here holds a secret beyond the enrolment QR and key shown once while setting up.
 */
export function SecurityView({ initial }: { initial: SecurityPageData }) {
  const [totp, setTotp] = useState(initial.totp);
  const [email, setEmail] = useState(initial.email);
  const timeZone = useClinicTimeZone();
  const { guarded, dialog } = useRecentAuth();

  return (
    <div className="flex max-w-2xl flex-col gap-6" data-security-view="">
      <div className="flex flex-col gap-1 border-b border-border pb-3">
        <h1 className="font-display text-title-1 text-fg">Sign-in and security</h1>
        <p className="text-body-sm text-fg-muted">Two-step sign-in, your sign-in email and the devices signed in to your account.</p>
      </div>

      <TotpSection totp={totp} onChange={setTotp} guarded={guarded} />
      <EmailSection email={email} isOwner={initial.isOwner} onChanged={setEmail} guarded={guarded} />

      <section aria-labelledby="security-sessions" className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4">
        <h2 id="security-sessions" className="flex items-center gap-2 text-title-3 text-fg">
          <LogOut className="size-4 text-fg-icon" aria-hidden="true" />
          Devices
        </h2>
        <p className="text-body-sm text-fg-muted" data-last-sign-in="">
          Last sign-in: {initial.lastSignInAt ? clinicDateText(initial.lastSignInAt, timeZone) : "not recorded"}
        </p>
        <p className="text-body-sm text-fg-muted">
          Sessions end by themselves after 14 days, or after 7 days without use. Signing out of all devices ends every session now,
          this one included.
        </p>
        <div>
          <Button variant="danger-quiet" onClick={() => void hardSignOut("everywhere")}>
            Sign out of all devices
          </Button>
        </div>
      </section>
      {dialog}
    </div>
  );
}

type Guarded = ReturnType<typeof useRecentAuth>["guarded"];

function TotpSection({
  totp,
  onChange,
  guarded,
}: {
  totp: SecurityPageData["totp"];
  onChange: (next: SecurityPageData["totp"]) => void;
  guarded: Guarded;
}) {
  const [setup, setSetup] = useState<{ factorId: string; qrCode: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      if (noteAppError(err) !== "skew") setError("We could not finish that. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const start = () =>
    run(async () => {
      const res = await guarded(() => startTotpEnrolmentAction());
      if (!res.ok) return setError(res.message);
      setSetup({ factorId: res.factorId, qrCode: res.qrCode, secret: res.secret });
      setCode("");
    });

  const verify = () =>
    run(async () => {
      if (!setup) return;
      const res = await guarded(() => verifyTotpEnrolmentAction({ factorId: setup.factorId, code: code.trim() }));
      if (!res.ok) {
        setCode("");
        return setError(res.message);
      }
      onChange({ factorId: setup.factorId, since: new Date().toISOString() });
      setSetup(null);
      notify.success("Two-step sign-in is on.");
    });

  const turnOff = () =>
    run(async () => {
      if (!totp) return;
      const res = await guarded(() => unenrolTotpAction({ factorId: totp.factorId }));
      if (!res.ok) return setError(res.code === "recent_auth_required" ? null : res.message);
      onChange(null);
      notify.success("Two-step sign-in is off.");
    });

  return (
    <section aria-labelledby="security-totp" className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4" data-totp-section="">
      <h2 id="security-totp" className="flex flex-wrap items-center gap-2 text-title-3 text-fg">
        <ShieldCheck className="size-4 text-fg-icon" aria-hidden="true" />
        Two-step sign-in
        <Badge color={totp ? "success" : "gray"} size="sm">
          {totp ? "On" : "Off"}
        </Badge>
      </h2>
      <p className="text-body-sm text-fg-muted">
        {totp
          ? "Signing in and sensitive changes ask for a code from your authenticator app."
          : "Protect your clinic: signing in and sensitive changes will also ask for a 6-digit code from an authenticator app on your phone."}
      </p>
      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}
      {!totp && !setup && (
        <div>
          <Button startIcon={<KeyRound aria-hidden="true" />} onClick={() => void start()} loading={busy}>
            Set up two-step sign-in
          </Button>
        </div>
      )}
      {!totp && setup && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void verify();
          }}
          data-totp-setup=""
        >
          <p className="text-body-sm text-fg">Scan this code with your authenticator app, then enter the 6-digit code it shows.</p>
          {/* eslint-disable-next-line @next/next/no-img-element -- an SVG data URL from Supabase Auth, shown once */}
          <img src={setup.qrCode} alt="QR code for your authenticator app" className="size-44 rounded-md border border-border bg-surface p-2" />
          <p className="text-body-sm text-fg-muted">
            Can&apos;t scan? Enter this key: <code className="break-all text-body-sm tracking-wide tabular-nums text-fg" data-totp-secret="">{setup.secret}</code>
          </p>
          <Field label="Code from the app" htmlFor="totp-enrol-code" required>
            <Input
              id="totp-enrol-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={busy} disabled={code.length !== 6}>
              Turn on
            </Button>
            <Button type="button" variant="secondary" onClick={() => setSetup(null)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {totp && (
        <div>
          <Button variant="secondary" onClick={() => void turnOff()} loading={busy}>
            Turn off two-step sign-in
          </Button>
        </div>
      )}
    </section>
  );
}

function EmailSection({
  email,
  isOwner,
  onChanged,
  guarded,
}: {
  email: string | null;
  isOwner: boolean;
  onChanged: (email: string) => void;
  guarded: Guarded;
}) {
  const [newEmail, setNewEmail] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [currentCode, setCurrentCode] = useState("");
  const [newCode, setNewCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      if (noteAppError(err) !== "skew") setError("We could not finish that. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const request = () =>
    run(async () => {
      const target = newEmail.trim().toLowerCase();
      const res = await guarded(() => requestEmailChangeAction({ newEmail: target }));
      if (!res.ok) return setError(res.code === "recent_auth_required" ? null : res.message);
      setSentTo(target);
    });

  const confirmEmailChange = () =>
    run(async () => {
      if (!sentTo) return;
      const res = await confirmEmailChangeAction({ newEmail: sentTo, currentCode: currentCode.trim(), newCode: newCode.trim() });
      if (!res.ok) return setError(res.message);
      onChanged(sentTo);
      setSentTo(null);
      setNewEmail("");
      setCurrentCode("");
      setNewCode("");
      notify.success("Your sign-in email was changed.");
    });

  return (
    <section aria-labelledby="security-email" className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-4" data-email-section="">
      <h2 id="security-email" className="flex items-center gap-2 text-title-3 text-fg">
        <Mail className="size-4 text-fg-icon" aria-hidden="true" />
        Sign-in email
      </h2>
      <p className="break-all text-body text-fg" data-current-email="">
        {email ?? "Not set"}
      </p>
      {!isOwner && (
        <p className="text-body-sm text-fg-muted">To use a different email, ask the clinic owner to remove you and invite the new address.</p>
      )}
      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}
      {isOwner && !sentTo && (
        <form
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            void request();
          }}
        >
          <Field label="New sign-in email" htmlFor="new-email" className="flex-1">
            <Input id="new-email" type="email" autoComplete="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} maxLength={254} />
          </Field>
          <Button type="submit" variant="secondary" loading={busy} disabled={!newEmail.includes("@")}>
            Send codes
          </Button>
        </form>
      )}
      {isOwner && sentTo && (
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void confirmEmailChange();
          }}
          data-email-confirm=""
        >
          <p className="text-body-sm text-fg-muted">We sent a code to your current email and another to {sentTo}. Enter both.</p>
          <Field label="Code sent to your current email" htmlFor="code-current" required>
            <Input id="code-current" inputMode="numeric" autoComplete="one-time-code" maxLength={10} value={currentCode} onChange={(e) => setCurrentCode(e.target.value.replace(/\D/g, ""))} />
          </Field>
          <Field label={`Code sent to ${sentTo}`} htmlFor="code-new" required>
            <Input id="code-new" inputMode="numeric" autoComplete="one-time-code" maxLength={10} value={newCode} onChange={(e) => setNewCode(e.target.value.replace(/\D/g, ""))} />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={busy} disabled={currentCode.length < 6 || newCode.length < 6}>
              Change email
            </Button>
            <Button type="button" variant="secondary" onClick={() => setSentTo(null)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
