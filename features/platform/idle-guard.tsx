"use client";

import { useEffect } from "react";
import { hardSignOut } from "@/lib/auth/hard-sign-out";
import { IDLE_INPUT_EVENTS } from "@/lib/auth/idle";

/**
 * V2-13c 13C-01 (SUB §9.2: "admin sessions time out after 30 minutes idle"): every portal screen signs this device out after
 * {@link PLATFORM_IDLE_MS} without input. The deadline is a wall-clock time, checked by a timer and whenever the tab becomes
 * visible again (a frozen background tab's timer may not fire), as the clinic idle guard does (V2-11 11-07).
 */
export const PLATFORM_IDLE_MS = 30 * 60 * 1000;

export function PlatformIdleGuard({ email }: { email: string }) {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastInput = Date.now();
    let signingOut = false;
    const signOut = () => {
      if (signingOut) return;
      signingOut = true;
      void hardSignOut("idle", undefined, { email });
    };
    const expired = () => Date.now() - lastInput >= PLATFORM_IDLE_MS;
    const arm = () => {
      if (signingOut) return;
      lastInput = Date.now();
      clearTimeout(timer);
      timer = setTimeout(() => (expired() ? signOut() : arm()), PLATFORM_IDLE_MS);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible" && expired()) signOut();
    };
    arm();
    for (const name of IDLE_INPUT_EVENTS) window.addEventListener(name, arm, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      for (const name of IDLE_INPUT_EVENTS) window.removeEventListener(name, arm, { capture: true });
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [email]);
  return null;
}

/** 13C-06a: on /platform-signed-out, ends this device's idle session at once (the shared hard sign-out). */
export function PlatformIdleSignOut() {
  useEffect(() => {
    void hardSignOut("idle");
  }, []);
  return null;
}
