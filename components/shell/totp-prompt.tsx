"use client";

import { useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Button, buttonClassName } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { dismissTotpPromptAction } from "@/features/auth/security-actions";
import { noteAppError } from "@/lib/pwa/skew";

/**
 * V2-11 11-04 (AUTH_REDESIGN §4.6): the owner TOTP prompt. The login page sets {@link TOTP_PROMPT_FLAG} in sessionStorage when
 * `recordSignInAction` says so (an owner without a verified factor who has not dismissed the prompt in 30 days); the shell
 * shows this notice above the page until the owner sets it up or chooses "Not now" (remembered on the account for 30 days).
 * Not a blocking step: the sign-in lands where it always did. The flag is cleared by every sign-out's purge.
 */
export const TOTP_PROMPT_FLAG = "clinicos.totp-prompt";

const subscribe = () => () => undefined;
const flagged = () => {
  try {
    return window.sessionStorage.getItem(TOTP_PROMPT_FLAG) === "1";
  } catch {
    return false;
  }
};
const onServer = () => false;

function clearFlag() {
  try {
    window.sessionStorage.removeItem(TOTP_PROMPT_FLAG);
  } catch {
    // nothing to clear
  }
}

/** CLQ-34: whether the prompt is flagged for this session (the phone Schedule offers "Set up two-step sign-in" in its menu instead of the notice). */
export function useTotpPromptFlagged(): boolean {
  return useSyncExternalStore(subscribe, flagged, onServer);
}

/** CLQ-34: the phone Schedule's menu item clears the flag as the notice's Set up does. */
export const clearTotpPromptFlag = () => clearFlag();

export function TotpPrompt({ pathname }: { pathname: string }) {
  const stored = useSyncExternalStore(subscribe, flagged, onServer);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!stored || hidden || pathname.startsWith("/profile/security")) return null;

  const notNow = async () => {
    setBusy(true);
    try {
      await dismissTotpPromptAction();
    } catch (err) {
      noteAppError(err);
    } finally {
      clearFlag();
      setHidden(true);
      setBusy(false);
    }
  };

  return (
    // CLQ-34: below 768 px the Schedule offers the set-up in its ⋯ menu instead (the PO-approved phone mock).
    <div className={cn("mb-4", pathname === "/schedule" && "max-md:hidden")} data-totp-prompt="">
      <Alert
        tone="info"
        title="Protect your clinic with two-step sign-in"
        action={
          <div className="flex flex-wrap gap-2">
            <Link href="/profile/security" onClick={clearFlag} className={buttonClassName({ variant: "primary", size: "sm" })}>
              <ShieldCheck className="size-4" aria-hidden="true" />
              Set up
            </Link>
            <Button size="sm" variant="secondary" onClick={() => void notNow()} loading={busy}>
              Not now
            </Button>
          </div>
        }
      >
        Signing in and sensitive changes will also ask for a code from an authenticator app on your phone.
      </Alert>
    </div>
  );
}
