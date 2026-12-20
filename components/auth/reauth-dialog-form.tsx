"use client";

import React, { useRef, useState } from "react";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { PasswordInput } from "@/components/auth/auth-form-parts";
import { TurnstileField, type TurnstileFieldHandle } from "@/components/auth/turnstile-field";
import { reauthenticateAction } from "@/features/auth/security-actions";
import type { RecentAuthMethod } from "@/lib/auth/recent-auth-rules";
import { publicEnv } from "@/lib/env";
import { noteAppError } from "@/lib/pwa/skew";

/**
 * The re-auth dialog itself (V2-11 11-04; see `useRecentAuth` in ./reauth-dialog.tsx). CLQ-31: its own module, loaded on first use,
 * so every screen that may need it (the payment-due banner sits in the dashboard layout) does not carry it in its first-load JS.
 */
export default function ReauthDialog({ method, onDone }: { method: RecentAuthMethod; onDone: (proved: boolean) => void }) {
  const [value, setValue] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const siteKey = publicEnv.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const turnstile = useRef<TurnstileFieldHandle>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    // CLQ-31 review: the dialog portals to <body>, but React events bubble along the component tree: a host that renders the
    // dialog inside its own <form> would otherwise get this submit too and run its guarded action a second time.
    event.stopPropagation();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const captchaToken = method !== "totp" && siteKey ? ((await turnstile.current?.token()) ?? null) : null;
      const result = await reauthenticateAction(
        method === "totp"
          ? { method, code: value.trim() }
          : method === "password_totp"
            ? { method, password: value, code: code.trim(), captchaToken }
            : { method, password: value, captchaToken },
      );
      if (captchaToken) turnstile.current?.reset();
      if (result.ok) {
        onDone(true);
        return;
      }
      setError(result.message);
      setValue("");
      setCode("");
    } catch (err) {
      noteAppError(err);
      setError("We could not confirm it's you. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onDone(false)}>
      <DialogContent data-reauth-dialog="">
        <DialogHeader>
          <DialogTitle>Confirm it&apos;s you</DialogTitle>
          <DialogDescription>
            {method === "totp"
              ? "This change needs a fresh code from your authenticator app."
              : method === "password_totp"
                ? "This change needs your password and a fresh code from your authenticator app. This device signed in before two-step sign-in was turned on."
                : "This change needs your password again."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} noValidate>
          <DialogBody>
            {method === "totp" ? (
              <Field label="Authenticator code" htmlFor="reauth-code" error={error ?? undefined} required>
                <Input
                  id="reauth-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]*"
                  maxLength={6}
                  value={value}
                  onChange={(e) => setValue(e.target.value.replace(/\D/g, ""))}
                  invalid={Boolean(error)}
                />
              </Field>
            ) : (
              <>
                <Field label="Password" htmlFor="reauth-password" error={error ?? undefined} required>
                  <PasswordInput
                    id="reauth-password"
                    autoComplete="current-password"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    invalid={Boolean(error)}
                  />
                </Field>
                {method === "password_totp" && (
                  <Field label="Authenticator code" htmlFor="reauth-code" required>
                    <Input
                      id="reauth-code"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]*"
                      maxLength={6}
                      value={code}
                      onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                      invalid={Boolean(error)}
                    />
                  </Field>
                )}
                <TurnstileField ref={turnstile} siteKey={siteKey} id="reauth-turnstile" action="reauth" />
              </>
            )}
          </DialogBody>
          <DialogFooter className="mt-4">
            <Button type="button" variant="secondary" onClick={() => onDone(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={value.length === 0 || (method === "password_totp" && code.length === 0)}>
              Confirm
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
