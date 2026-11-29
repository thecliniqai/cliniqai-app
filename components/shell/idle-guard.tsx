"use client";

import { useEffect } from "react";
import { hardSignOut } from "@/lib/auth/hard-sign-out";
import { IDLE_INPUT_EVENTS, IDLE_SIGN_OUT_MS, isIdleGuardedPath } from "@/lib/auth/idle";

/**
 * V2-11 11-04 (D-9; lib/auth/idle.ts): on the consultation and patient-record screens, signs this device out after 10 minutes
 * without input and hides the page while the tab is hidden. Renders nothing; inactive on every other screen.
 */
export function IdleGuard({ pathname, email }: { pathname: string; email: string }) {
  const guarded = isIdleGuardedPath(pathname);

  useEffect(() => {
    if (!guarded) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void hardSignOut("idle", undefined, { email }), IDLE_SIGN_OUT_MS);
    };
    let covered = false;
    const onVisibility = () => {
      const root = document.documentElement;
      if (document.visibilityState === "hidden") {
        root.style.visibility = "hidden";
        root.setAttribute("data-phi-covered", "");
        covered = true;
      } else if (covered) {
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
      if (covered) {
        document.documentElement.style.visibility = "";
        document.documentElement.removeAttribute("data-phi-covered");
      }
    };
  }, [guarded, email]);

  return null;
}
