/**
 * V2-11 11-04 (D-9, AUTH_REDESIGN §3.6, PWA R14; T-11-10): the idle local sign-out on shared consult-room devices. Pure rules;
 * `components/shell/idle-guard.tsx` wires them to the browser.
 *
 * - Screens: the consultation (and its prescription), and a patient's record (`/patients/<id>` and its tabs). Today and every
 *   other screen are exempt (no clinical notes on the front desk's board).
 * - After {@link IDLE_SIGN_OUT_MS} without input on such a screen: `hardSignOut("idle")` (this device only), landing on
 *   `/login` with the email prefilled from this tab's sessionStorage (11-07, review A L-4: never in the URL). The deadline is
 *   a wall-clock time checked by a timer AND whenever the tab becomes visible again (11-07, review I L-1: a frozen background
 *   tab's timer may not have fired; the page stays covered until the sign-out leaves it).
 * - While the tab is hidden on such a screen, the page is hidden so the app switcher's snapshot shows no patient data.
 */
export const IDLE_SIGN_OUT_MS = 10 * 60 * 1000;

/** Input that counts as use. */
export const IDLE_INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

const RECORD = /^\/patients\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/|$)/i;

export function isIdleGuardedPath(pathname: string): boolean {
  return pathname.startsWith("/consultation/") || RECORD.test(pathname);
}
