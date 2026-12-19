"use client";

import { useState } from "react";
import { hardSignOut } from "@/lib/auth/hard-sign-out";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";

/**
 * CLQ-13: the onboarding shell's one "Sign out" (a quiet text button). Same behaviour as `AccessSignOut` (V2-06 06-06): with
 * JavaScript `hardSignOut("user")` (server revocation, the device purge, a hard navigation to `/login`); the form POST to
 * `/auth/signout` is the no-JavaScript fallback. It renders once: the shell moves it (top bar on phones, rail foot from `lg`).
 */
export function OnboardingSignOut({ className }: { className?: string }) {
  const [pending, setPending] = useState(false);
  return (
    <form
      method="post"
      action="/auth/signout"
      className={className}
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        setPending(true);
        void hardSignOut("user");
      }}
    >
      <input type="hidden" name="scope" value="local" />
      <button
        type="submit"
        aria-disabled={pending || undefined}
        className={cn(
          "inline-flex min-h-control items-center rounded-sm px-1 text-body-sm font-medium text-fg-secondary hover:text-fg hover:underline focus-visible:focus-ring min-[45rem]:px-0 min-[45rem]:text-label",
        )}
      >
        {en.subscription.sign_out}
      </button>
    </form>
  );
}
