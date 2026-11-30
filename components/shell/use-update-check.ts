"use client";

import { useState } from "react";
import { notify } from "@/components/ui/toast";
import { checkForUpdatesNow } from "./pwa-runtime";

export const LATEST_TEXT = "You're on the latest version";
export const CHECK_FAILED_TEXT = "Couldn't check for updates. Try again when you're online.";

/**
 * "Check for updates" (V2-06 06-06; V2-11 11-05: one hook for the More sheet, the user menu and Profile). One check = the service worker's
 * `update()` (`checkForWorkerUpdate`) and the session-status poll: a new version shows the update toast; none toasts "You're on the latest
 * version"; a check that got no answer (offline, timeout, 5xx; 06-09c IND L-1) is never "latest". `onSettled` runs before the toast (the More
 * sheet closes itself there).
 */
export function useUpdateCheck(onSettled?: () => void): { checking: boolean; check: () => Promise<void> } {
  const [checking, setChecking] = useState(false);
  async function check() {
    if (checking) return;
    setChecking(true);
    try {
      const outcome = await checkForUpdatesNow();
      onSettled?.();
      if (outcome === "update") return; // the update toast is showing
      if (outcome === "none") notify.info(LATEST_TEXT);
      else if (outcome === "skipped" || outcome === "failed") notify.info(CHECK_FAILED_TEXT);
    } finally {
      setChecking(false);
    }
  }
  return { checking, check };
}
