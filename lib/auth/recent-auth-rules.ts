/**
 * V2-11 11-04 (D-11, AUTH_REDESIGN §3.5, §4.6): the recent-authentication rule, pure and isomorphic (the server guard
 * `lib/auth/recent-auth.ts` decides with it; the re-auth dialog reads the refusal it produces).
 *
 * - A user with a verified TOTP factor needs an `aal2` session whose newest TOTP verification is at most
 *   {@link RECENT_AUTH_SECONDS} old (a code typed for this action or at sign-in within the window). A password is not
 *   enough for them (a password re-entry would even lower the session to aal1).
 * - A user without a factor needs a password proven at most {@link RECENT_AUTH_SECONDS} ago (the `password` amr entry:
 *   its timestamp moves on every password sign-in, a re-auth included; an emailed code never counts).
 * - `most-sensitive` also needs the session to be live in `auth.sessions` (the guard asks `session_is_live`).
 * - V2-11 11-07 (review HIGH-2), 11-07b: the factor counts only when the session also holds a `password` amr no older than
 *   {@link RECENT_AUTH_SECONDS} before the factor's enrolment (any later password sign-in satisfies it; enrolment itself needs a
 *   fresh password), at any factor age: an attacker who enrols a factor on an unattended session without the password never
 *   gets anything from it. Such a session (e.g. a second device signed in before the factor existed) is asked for the
 *   password AND a code (`password_totp`): the password re-entry gives the session a new password amr, the code makes it aal2.
 * The database applies the same rule (`private.recent_auth_ok`, migration 000175) in every D-11 command.
 * Never sends email. Clock skew of a few seconds into the future is tolerated.
 */

export const RECENT_AUTH_SECONDS = 600;
const CLOCK_SKEW_SECONDS = 30;

export type RecentAuthLevel = "sensitive" | "most-sensitive";
export type RecentAuthMethod = "totp" | "password" | "password_totp";

/** The machine reason every refusal carries (`AppError.reason`, or `reason` on the older result shapes). */
export const RECENT_AUTH_REQUIRED = "RECENT_AUTH_REQUIRED";

/** The fixed refusal text per method; the dialog tells which step to show from it (older result shapes carry only a string). */
export const RECENT_AUTH_MESSAGES: Readonly<Record<RecentAuthMethod, string>> = {
  totp: "Enter the code from your authenticator app to continue.",
  password: "Enter your password again to continue.",
  password_totp: "Enter your password and a code from your authenticator app to continue.",
};

export interface RecentAuthFacts {
  hasTotp: boolean;
  aal: string | null;
  amr: unknown;
  /** Only read for `most-sensitive`. */
  sessionLive: boolean;
  /** The newest verified factor's enrolment time (epoch ms; `public.my_totp_factor`). Only read when `hasTotp`; absent = not checked. */
  factorEnrolledAtMs?: number | null;
  level: RecentAuthLevel;
  nowMs: number;
}

export type RecentAuthVerdict = { ok: true } | { ok: false; method: RecentAuthMethod };

/** The newest timestamp (epoch seconds) of the given amr methods, or null. */
export function newestAmr(amr: unknown, methods: readonly string[]): number | null {
  if (!Array.isArray(amr)) return null;
  let newest: number | null = null;
  for (const entry of amr) {
    if (!entry || typeof entry !== "object") continue;
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    if (typeof method !== "string" || !methods.includes(method) || typeof timestamp !== "number" || !Number.isFinite(timestamp)) continue;
    if (newest === null || timestamp > newest) newest = timestamp;
  }
  return newest;
}

function withinWindow(timestamp: number | null, nowMs: number): boolean {
  if (timestamp === null) return false;
  const age = Math.floor(nowMs / 1000) - timestamp;
  return age >= -CLOCK_SKEW_SECONDS && age <= RECENT_AUTH_SECONDS;
}

/** Whether the session proved the password no earlier than 600 s before the factor's enrolment (11-07b: at any factor age). */
function factorProven(facts: RecentAuthFacts): boolean {
  const enrolledAtMs = facts.factorEnrolledAtMs;
  if (enrolledAtMs === undefined || enrolledAtMs === null) return true;
  const password = newestAmr(facts.amr, ["password"]);
  return password !== null && password >= Math.floor(enrolledAtMs / 1000) - RECENT_AUTH_SECONDS;
}

export function recentAuthVerdict(facts: RecentAuthFacts): RecentAuthVerdict {
  const method: RecentAuthMethod = !facts.hasTotp ? "password" : factorProven(facts) ? "totp" : "password_totp";
  if (facts.level === "most-sensitive" && !facts.sessionLive) return { ok: false, method };
  if (facts.hasTotp) {
    if (method === "password_totp" || facts.aal !== "aal2") return { ok: false, method };
    if (!withinWindow(newestAmr(facts.amr, ["totp", "mfa/totp"]), facts.nowMs)) return { ok: false, method };
    return { ok: true };
  }
  return withinWindow(newestAmr(facts.amr, ["password"]), facts.nowMs) ? { ok: true } : { ok: false, method };
}

/**
 * Whether an action's answer is a recent-auth refusal, and which step it asks for. Reads the three result shapes the
 * listed actions return: `{ ok: false, error: AppError }`, `{ success: false, error: string }`, a route's JSON
 * `{ error: string, reason }` and the account actions' `{ ok: false, code: "recent_auth_required", message }`.
 */
export function recentAuthRefusal(result: unknown): RecentAuthMethod | null {
  if (!result || typeof result !== "object") return null;
  const r = result as { error?: unknown; reason?: unknown; code?: unknown; message?: unknown };
  const message =
    typeof r.error === "string"
      ? r.error
      : r.error && typeof r.error === "object" && (r.error as { reason?: unknown }).reason === RECENT_AUTH_REQUIRED
        ? (r.error as { message?: unknown }).message
        : r.code === "recent_auth_required"
          ? r.message
          : null;
  if (message === RECENT_AUTH_MESSAGES.totp) return "totp";
  if (message === RECENT_AUTH_MESSAGES.password) return "password";
  if (message === RECENT_AUTH_MESSAGES.password_totp) return "password_totp";
  return null;
}

/** CLQ-31: what a screen shows when the user closed the re-auth dialog without proving it (the step's own text names a field that is gone). */
export const REAUTH_DISMISSED_MESSAGE = "Confirm it's you to continue.";

/** The message for a `guarded` call's final answer: the dismissed-dialog text for a recent-auth refusal, else `fallback`. */
export function reauthOutcomeMessage(result: unknown, fallback: string): string {
  return recentAuthRefusal(result) ? REAUTH_DISMISSED_MESSAGE : fallback;
}
