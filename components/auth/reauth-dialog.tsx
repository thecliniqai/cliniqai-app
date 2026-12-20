"use client";

import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { recentAuthRefusal, type RecentAuthMethod } from "@/lib/auth/recent-auth-rules";

// CLQ-31: the dialog (form, Turnstile, the reauthenticate action) loads when a refusal first needs it (route-js ceilings).
const ReauthDialog = lazy(() => import("@/components/auth/reauth-dialog-form"));

/**
 * V2-11 11-04 (D-11, AUTH_REDESIGN §3.5): the re-auth dialog. `useRecentAuth()` gives a screen `guarded(call)`: it runs the
 * call; when the server answers the recent-auth refusal (`RECENT_AUTH_REQUIRED`, read by `recentAuthRefusal`), it asks the
 * user for the code from their authenticator app (TOTP users) or their password (with Turnstile when configured), proves
 * it through `reauthenticateAction` (the session itself is upgraded: aal2 with a fresh code, or a new password session),
 * then runs the call ONCE more and returns that answer. Cancel returns the refusal unchanged. Never sends email.
 * 11-07b: `password_totp` (a TOTP user whose session is older than the factor, e.g. a second device signed in before it was
 * enrolled) asks for the password AND a code in one form.
 */

interface Pending {
  method: RecentAuthMethod;
  resolve: (proved: boolean) => void;
}

export function useRecentAuth(): {
  guarded: <T>(call: () => Promise<T>) => Promise<T>;
  dialog: React.ReactNode;
} {
  const [pending, setPending] = useState<Pending | null>(null);

  // CLQ-31 review: a newer prompt, or the host unmounting while a prompt is open, settles the older one as "not proved", so no
  // caller's busy state or in-flight guard waits on a promise that can never resolve.
  const open = useRef<Pending | null>(null);
  const ask = useCallback(
    (method: RecentAuthMethod) =>
      new Promise<boolean>((resolve) => {
        open.current?.resolve(false);
        const next = { method, resolve };
        open.current = next;
        setPending(next);
      }),
    [],
  );
  useEffect(() => () => open.current?.resolve(false), []);

  const guarded = useCallback(
    async <T,>(call: () => Promise<T>): Promise<T> => {
      const first = await call();
      const method = recentAuthRefusal(first);
      if (!method) return first;
      const proved = await ask(method);
      return proved ? call() : first;
    },
    [ask],
  );

  const finish = (proved: boolean) => {
    pending?.resolve(proved);
    if (open.current === pending) open.current = null;
    setPending(null);
  };

  const dialog = pending ? (
    <Suspense fallback={null}>
      <ReauthDialog method={pending.method} onDone={finish} />
    </Suspense>
  ) : null;
  return { guarded, dialog };
}

/** Reads a fetch Response's JSON refusal (the DPDP export route answers 403 `{ error, reason }`). */
export async function routeRefusal(response: Response): Promise<RecentAuthMethod | null> {
  if (response.status !== 403) return null;
  try {
    return recentAuthRefusal(await response.clone().json());
  } catch {
    return null;
  }
}
