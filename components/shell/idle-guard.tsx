"use client";

import { useEffect } from "react";
import { hardSignOut } from "@/lib/auth/hard-sign-out";
import { IDLE_INPUT_EVENTS, IDLE_SIGN_OUT_MS, isIdleGuardedPath } from "@/lib/auth/idle";

/**
 * V2-11 11-04 (D-9; lib/auth/idle.ts): on the consultation and patient-record screens, signs this device out after 10 minutes
 * without input and hides the page while the tab is hidden. Renders nothing; inactive on every other screen. 11-07 (I L-1): a
 * return to the tab after the deadline (the background timer frozen) keeps the page covered and signs out at once.
 */
export function IdleGuard({ pathname, email }: { pathname: string; email: string }) {
  const guarded = isIdleGuardedPath(pathname);

  useEffect(() => {
    if (!guarded) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // V2-11 11-07 (review I L-1): the deadline is a wall-clock time. A background tab's timer can be frozen or throttled past it, so
    // the return to the tab checks it too, and a passed deadline keeps the page covered and signs out at once.
    let lastInput = Date.now();
    let signingOut = false;
    const signOut = () => {
      if (signingOut) return;
      signingOut = true;
      void hardSignOut("idle", undefined, { email });
    };
    const expired = () => Date.now() - lastInput >= IDLE_SIGN_OUT_MS;
    const arm = () => {
      if (signingOut) return;
      lastInput = Date.now();
      clearTimeout(timer);
      timer = setTimeout(() => (expired() ? signOut() : arm()), IDLE_SIGN_OUT_MS);
    };
    let covered = false;
    const cover = () => {
      const root = document.documentElement;
      root.style.visibility = "hidden";
      root.setAttribute("data-phi-covered", "");
      covered = true;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        cover();
      } else if (expired() || signingOut) {
        if (!covered) cover();
        signOut();
      } else if (covered) {
        const root = document.documentElement;
        root.style.visibility = "";
        root.removeAttribute("data-phi-covered");
        covered = false;
      }
    };
    arm();
    for (const name of IDLE_INPUT_EVENTS) window.addEventListener(name, arm, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      for (const name of IDLE_INPUT_EVENTS) window.removeEventListener(name, arm, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
      if (covered && !signingOut) {
        document.documentElement.style.visibility = "";
        document.documentElement.removeAttribute("data-phi-covered");
      }
    };
  }, [guarded, email]);

  return null;
}
