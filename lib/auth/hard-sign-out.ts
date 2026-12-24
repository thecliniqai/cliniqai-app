import { runCleanups } from "@/lib/pwa/cleanup";
import { purgeDeviceState } from "@/lib/pwa/purge";
import { announceSignOut } from "@/lib/pwa/auth-broadcast";
import { reportClientError } from "@/lib/log/client";

/**
 * `hardSignOut(reason)`: the ONE exit helper for every way a user leaves a signed-in device (PWA_STRATEGY §4 D-5,
 * adapted to V2-03's `POST /auth/signout`; V2-06 06-05, rulings R-18, R-19; 06-09a H-WEBKIT, M-EVERYWHERE, M-TABS,
 * A L-3; T-03-13, T-06-03). Browser-only.
 *
 * Order (no step can hold the exit: every await is raced against a real timer, and steps 1 to 4 share one deadline):
 * 1. `runCleanups("signout")`: Realtime unsubscribes, in-flight aborts, in-memory state (`lib/pwa/cleanup.ts`). Then
 *    the page's content is hidden and made inert (every reason except `recovery`; 06-09b, re-verification N-2), so no
 *    patient data stays on screen or usable while the server call below is in flight.
 * 2. `announceSignOut()`: every other tab of the origin purges and leaves too (`lib/pwa/auth-broadcast.ts`).
 * 3. `POST /auth/signout` as a fetch caller (header {@link SIGN_OUT_FETCH_HEADER}; `scope=global` only for
 *    "everywhere"): GoTrue revokes the session, the auth cookies are deleted, `Clear-Site-Data: "cache"`. The route
 *    answers fetch callers 200 JSON when GoTrue revoked the session and 502 JSON when it could not (it then deletes
 *    this device's cookies anyway). Never a redirect: WebKit never settles a `redirect: "manual"` fetch of a 303 that
 *    carries `Clear-Site-Data` (06-09a evidence `webkit-signout-answer-probe.txt`), and no `AbortSignal.timeout`
 *    dependency (Safari < 16 has none).
 * 4. Only when the server call failed (offline, timeout, refused): the browser client's `auth.signOut` with the same
 *    scope (the only client `signOut` allowed: `signout-guard` UI-policy rule), and every Supabase auth cookie expired
 *    in the browser (they are JS-readable with @supabase/ssr), so this device is signed out even with no network.
 * 5. Always (a `finally`): the page's content is hidden and made inert again (the backstop for step 1's; if the
 *    navigation below cannot happen, e.g. a browser that refuses it offline, no patient data stays on screen), then `purgeDeviceState()` (caches outside the
 *    allowlist, `sessionStorage`, non-preference `localStorage`, IndexedDB), then `location.replace(target)`: a hard
 *    navigation (no React tree with patient data survives; Back does not return to this entry). Offline, the service
 *    worker answers with `/offline`.
 *
 * "Sign out of all devices" never reports success it did not get: when neither the route nor the browser client got
 * GoTrue to revoke every session, this device is still signed out and the target is `/login?signout=partial`, where
 * the user is told the other devices are still signed in ({@link PARTIAL_SIGN_OUT_TARGET}).
 *
 * Reasons: `user` (Sign out), `everywhere` (Sign out of all devices), `switch` (Switch user: plain `/login`, nothing
 * prefilled), `expired` and `removed` (06-06's session-status reaction), `idle` (V2-11 AUTH-09 timer), `recovery`
 * (the forgot-password page ending its recovery session, and since CLQ-14 the signup page ending its emailed-code session before
 * it offers Sign in: same sign-out and purge, no navigation). A second call while
 * one runs returns the same promise; an "everywhere" call during a weaker run escalates it (global scope if the
 * server call has not been sent yet, otherwise the partial notice). A subscription lock is NOT a sign-out (D-8).
 */
export const SIGN_OUT_REASONS = ["user", "everywhere", "switch", "expired", "removed", "idle", "recovery"] as const;
export type SignOutReason = (typeof SIGN_OUT_REASONS)[number];

export const SIGN_OUT_FETCH_HEADER = "x-clinicos-signout";
export const SIGN_OUT_FETCH_VALUE = "fetch";
export const SIGN_OUT_TARGET = "/login";
export const PARTIAL_SIGN_OUT_TARGET = "/login?signout=partial";
/** What `/login?signout=partial` tells the user (fixed copy; retry = sign in and choose the item again). */
export const PARTIAL_SIGN_OUT_NOTICE =
  "You're signed out on this device, but we couldn't sign out your other devices. Sign in and choose \"Sign out of all devices\" again to retry.";

export const CLEANUP_BUDGET_MS = 2000;
export const SERVER_SIGN_OUT_TIMEOUT_MS = 5000;
export const LOCAL_SIGN_OUT_TIMEOUT_MS = 3000;
/** Steps 1 to 4 together; the purge and the navigation run after it whatever happened. */
export const SIGN_OUT_DEADLINE_MS = 8000;
export const PURGE_TIMEOUT_MS = 3000;

/** `@supabase/ssr` auth cookie names (whole or chunked) and the PKCE verifier; same shape as `app/auth/signout/route.ts`. */
export const SUPABASE_AUTH_COOKIE = /^sb-[a-z0-9-]+-auth-token(?:-code-verifier)?(?:\.\d+)?$/;

/** Same value as `lib/supabase/server.ts` `ACTIVE_TENANT_COOKIE` (restated: that module is server-only). */
export const ACTIVE_TENANT_COOKIE_NAME = "clinic_active_tenant";

export type SignOutScope = "local" | "global";
/** `revoked`: GoTrue ended the session(s); `here-only`: this device is signed out, the revocation failed; `failed`: no answer. */
export type ServerOutcome = "revoked" | "here-only" | "failed";

/** What `hardSignOut` touches, injected so tests/pwa/hard-sign-out.spec.ts runs it in Node. */
export interface HardSignOutDeps {
  runCleanups: () => Promise<void>;
  announce: () => void;
  fetch: typeof fetch;
  /** The browser client's `auth.signOut({ scope })`; true only when GoTrue confirmed it. */
  signOutLocally: (scope: SignOutScope) => Promise<boolean>;
  expireAuthCookies: () => void;
  /** Hides the page and makes it inert (no patient data on screen while, or if, the navigation does not happen). */
  conceal: () => void;
  purge: () => Promise<{ failed: string[] }>;
  replace: (url: string) => void;
  /** V2-11 11-07 (review A L-4): keeps the idle sign-out's email for the login page in this tab's sessionStorage (never the URL). */
  rememberLoginEmail?: (email: string) => void;
  /**
   * CLQ-43 (flaky offline sign-out, CI run 51381712403): whether this document has already left for `/login` after a sign-out, and the
   * marker set just before it does. `location.replace` does not stop the page at once: until the next document commits, its timers and
   * listeners still run (a session-status retry, the idle timer, a lock or a broadcast). A check that fires then finds the cookies gone,
   * answers "expired", and a second `hardSignOut` would POST `/auth/signout` again from a page that is unloading. Once the document is
   * leaving, a later call only purges again (local, idempotent, no request) and asks for the same navigation again (absent in a
   * test = never leaving). The value is the URL the run left for (`/login` or `/login?signout=partial`), null while not leaving.
   */
  documentLeaving?: () => string | null;
  markDocumentLeaving?: (url: string) => void;
}

/** The browser's "this document left after a sign-out" target (see {@link HardSignOutDeps.documentLeaving}); null = not leaving. */
let browserDocumentLeaving: string | null = null;
let pageshowListening = false;

function listenForRestore(): void {
  if (pageshowListening || typeof window === "undefined") return;
  pageshowListening = true;
  // Defensive only: a page left with `location.replace` is not kept in the back/forward cache, so this does not fire today. Were a
  // page ever restored from it, it would be a live document again and must be able to sign out again.
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) browserDocumentLeaving = null;
  });
}

/** V2-11 11-07 (review A L-4): the sessionStorage key the login page reads (and removes) to prefill the email after an idle sign-out. */
export const IDLE_LOGIN_EMAIL_KEY = "clinicos.idle.loginEmail";

/** Hides `document` and makes it inert (also used by a tab that follows another tab's sign-out). */
export function concealDocument(doc: Document = document): void {
  doc.documentElement.style.visibility = "hidden";
  doc.documentElement.setAttribute("inert", "");
}

function browserDeps(): HardSignOutDeps {
  return {
    runCleanups: () => runCleanups("signout"),
    announce: () => announceSignOut(),
    fetch: (input, init) => window.fetch(input, init),
    signOutLocally: async (scope) => {
      // Loaded only on this fallback path, so the menu bundle does not carry supabase-js.
      const { createClient } = await import("@/lib/supabase/client");
      const { error } = await createClient().auth.signOut({ scope });
      return !error;
    },
    expireAuthCookies: () => {
      for (const pair of document.cookie.split(";")) {
        const name = pair.split("=")[0]?.trim();
        // Only cookies this page can see: the Supabase auth cookies. The active-clinic pin (`clinic_active_tenant`) is
        // HttpOnly since 06-09d, so `document.cookie` neither lists nor expires it; a server answer does: `/auth/signout`
        // on every sign-out it handles, and the proxy on the first request it finds signed out (06-09d close, L-N4),
        // i.e. the next request this device sends once it is online again. The name stays in the test as a
        // safeguard only: no build has ever written a JS-readable pin, so today it never matches.
        if (name && (SUPABASE_AUTH_COOKIE.test(name) || name === ACTIVE_TENANT_COOKIE_NAME)) {
          document.cookie = `${name}=; Max-Age=0; path=/; SameSite=Lax`;
        }
      }
    },
    conceal: () => concealDocument(),
    purge: () => purgeDeviceState(),
    rememberLoginEmail: (email) => {
      try {
        window.sessionStorage.setItem(IDLE_LOGIN_EMAIL_KEY, email);
      } catch {
        // Storage unavailable: the login page starts empty.
      }
    },
    replace: (url) => window.location.replace(url),
    documentLeaving: () => browserDocumentLeaving,
    markDocumentLeaving: markBrowserDocumentLeaving,
  };
}

function markBrowserDocumentLeaving(url: string): void {
  listenForRestore();
  browserDocumentLeaving = url;
}

/** For tests: this module's browser deps (`window`-free parts only are exercised in Node). */
export function browserDepsForTests(): HardSignOutDeps {
  return browserDeps();
}

/** For tests: a new page (a real page leaves for /login once the flag is set). */
export function resetDocumentLeavingForTests(): void {
  browserDocumentLeaving = null;
}

/**
 * What the route's answer to a fetch caller means: 200 `{ revoked: true }` → revoked; 502 `{ revoked: false }` → this
 * device is signed out but GoTrue did not revoke; anything else (a 303 from an older route, 403, 500, HTML) → failed.
 */
export async function readServerOutcome(response: Pick<Response, "status" | "json">): Promise<ServerOutcome> {
  if (response.status !== 200 && response.status !== 502) return "failed";
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return "failed";
  }
  const revoked = body !== null && typeof body === "object" ? (body as { revoked?: unknown }).revoked : undefined;
  if (response.status === 200 && revoked === true) return "revoked";
  if (response.status === 502 && revoked === false) return "here-only";
  return "failed";
}

const TIMEOUT = Symbol("timeout");

/** `work`, or TIMEOUT after `ms` (a plain timer: it fires even when the work never settles). Never rejects. */
async function within<T>(work: () => Promise<T>, ms: number): Promise<T | typeof TIMEOUT | Error> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(work)
        .catch((err: unknown) => (err instanceof Error ? err : new Error("rejected"))),
      new Promise<typeof TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface RunState {
  reason: SignOutReason;
  target: string;
  /** V2-11 11-04 (D-9) / 11-07 (A L-4): the email an idle sign-out prefills on this device (sessionStorage, written after the purge). */
  loginEmail: string | null;
  /** Set when "everywhere" is asked for, at the start or during the run (A L-3). */
  wantsGlobal: boolean;
  /** The scope actually sent to the server, once sent. */
  sentScope: SignOutScope | null;
  /** Set when the deadline passed: steps still pending afterwards do nothing more. */
  over: boolean;
}

async function serverSignOut(scope: SignOutScope, deps: HardSignOutDeps): Promise<ServerOutcome> {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const answer = await within(
    async () => {
      const response = await deps.fetch("/auth/signout", {
        method: "POST",
        body: new URLSearchParams({ scope }),
        headers: { [SIGN_OUT_FETCH_HEADER]: SIGN_OUT_FETCH_VALUE, accept: "application/json" },
        redirect: "manual",
        credentials: "same-origin",
        signal: controller?.signal,
      });
      return readServerOutcome(response);
    },
    SERVER_SIGN_OUT_TIMEOUT_MS,
  );
  if (answer === TIMEOUT) controller?.abort();
  return answer === TIMEOUT || answer instanceof Error ? "failed" : answer;
}

/** Steps 1 to 4. Resolves to whether every session the user asked to end has ended ("partial" when not). */
async function signOutSteps(state: RunState, deps: HardSignOutDeps): Promise<"done" | "partial"> {
  const cleaned = await within(() => deps.runCleanups(), CLEANUP_BUDGET_MS);
  if (cleaned instanceof Error) reportClientError("auth.hard_sign_out_cleanup", cleaned);
  if (state.over) return "partial";

  // 06-09b (re-verification N-2): the patient screen goes away now, not after the server call (up to 5 s on a slow
  // link, 8 s at worst). `run()`'s final conceal stays as the backstop. "recovery" keeps its page (no navigation).
  if (state.reason !== "recovery") {
    try {
      deps.conceal();
    } catch (err) {
      reportClientError("auth.hard_sign_out_conceal", err);
    }
  }

  try {
    deps.announce();
  } catch (err) {
    reportClientError("auth.hard_sign_out_announce", err);
  }

  const scope: SignOutScope = state.wantsGlobal ? "global" : "local";
  state.sentScope = scope;
  const server = await serverSignOut(scope, deps);
  if (state.over) return "partial";

  let revokedAsAsked = server === "revoked";
  if (server === "failed") {
    const local = await within(() => deps.signOutLocally(scope), LOCAL_SIGN_OUT_TIMEOUT_MS);
    if (local instanceof Error) reportClientError("auth.hard_sign_out_local", local);
    if (state.over) return "partial";
    revokedAsAsked = local === true;
    deps.expireAuthCookies();
  }
  // "everywhere" asked after a local call went out cannot be honoured any more: the session is gone.
  if (state.wantsGlobal && (scope !== "global" || !revokedAsAsked)) return "partial";
  return "done";
}

async function run(state: RunState, deps: HardSignOutDeps): Promise<void> {
  let outcome: "done" | "partial" | typeof TIMEOUT | Error = TIMEOUT;
  try {
    outcome = await within(() => signOutSteps(state, deps), SIGN_OUT_DEADLINE_MS);
  } finally {
    state.over = true;
    if (outcome === TIMEOUT || outcome instanceof Error) {
      // The steps did not finish (a stuck primitive): this device must still hold no auth cookie.
      try {
        deps.expireAuthCookies();
      } catch (err) {
        reportClientError("auth.hard_sign_out_cookies", err);
      }
    }
    if (state.reason !== "recovery") {
      try {
        deps.conceal();
      } catch (err) {
        reportClientError("auth.hard_sign_out_conceal", err);
      }
    }
    // J-A7 follow-up: the purge is started here, synchronously, not from a microtask, so its synchronous storage steps
    // (`sessionStorage` cleared, `lib/pwa/purge.ts`) are done before anything below runs, whether the purge then settles or
    // is given up after PURGE_TIMEOUT_MS. The idle email written after it therefore always survives; the purge's
    // asynchronous remainder (Cache Storage, IndexedDB) never touches sessionStorage.
    let purging: Promise<{ failed: string[] }>;
    try {
      purging = deps.purge();
    } catch (err) {
      purging = Promise.reject(err);
    }
    const purged = await within(() => purging, PURGE_TIMEOUT_MS);
    if (purged instanceof Error) reportClientError("auth.hard_sign_out_purge", purged);
    else if (purged !== TIMEOUT && purged.failed.length > 0) {
      reportClientError("auth.hard_sign_out_purge", new Error(`purge failed: ${purged.failed.join(",")}`));
    }
    const partial = outcome === "partial" || (state.wantsGlobal && outcome !== "done");
    // Written after the purge's sessionStorage step (above), never before: the purge would clear it.
    if (state.loginEmail && deps.rememberLoginEmail) {
      try {
        deps.rememberLoginEmail(state.loginEmail);
      } catch (err) {
        reportClientError("auth.hard_sign_out_email", err);
      }
    }
    if (state.reason !== "recovery") {
      const destination = partial ? PARTIAL_SIGN_OUT_TARGET : state.target;
      deps.markDocumentLeaving?.(destination);
      deps.replace(destination);
    }
  }
}

let current: { state: RunState; promise: Promise<void> } | null = null;

/**
 * V2-11 11-04 (D-9, AUTH §3.6): the idle sign-out's target. 11-07 (review A L-4): plain `/login`; the email is prefilled from this
 * tab's sessionStorage ({@link IDLE_LOGIN_EMAIL_KEY}), so it never lands in history, access logs or RUM.
 */
export function idleSignOutTarget(): string {
  return SIGN_OUT_TARGET;
}

export function hardSignOut(
  reason: SignOutReason,
  deps: HardSignOutDeps = browserDeps(),
  options: { email?: string | null } = {},
): Promise<void> {
  if (!SIGN_OUT_REASONS.includes(reason)) throw new Error("unknown sign-out reason");
  if (current) {
    if (reason === "everywhere") current.state.wantsGlobal = true;
    return current.promise;
  }
  // This document already signed out and left for /login: nothing is left to sign out, so no second POST (nor cleanups)
  // goes out. The local purge runs again (idempotent, no request) and the same navigation is asked again: a browser can refuse
  // it (WebKit while offline under a service worker) and keep the page, which must still reach /login, e.g. when the `online`
  // check answers 401. The URL is the one the run left for, so a pending `/login?signout=partial` keeps its notice.
  const leftFor = deps.documentLeaving?.() ?? null;
  if (leftFor !== null) return leaveAgain(reason, leftFor, deps);
  const target = reason === "idle" ? idleSignOutTarget() : SIGN_OUT_TARGET;
  const loginEmail = reason === "idle" && options.email ? options.email : null;
  const state: RunState = { reason, target, loginEmail, wantsGlobal: reason === "everywhere", sentScope: null, over: false };
  const promise = run(state, deps).finally(() => {
    current = null;
  });
  current = { state, promise };
  return promise;
}

async function leaveAgain(reason: SignOutReason, url: string, deps: Pick<HardSignOutDeps, "purge" | "replace">): Promise<void> {
  try {
    const purged = await within(() => deps.purge(), PURGE_TIMEOUT_MS);
    if (purged instanceof Error) reportClientError("auth.hard_sign_out_purge", purged);
  } catch (err) {
    reportClientError("auth.hard_sign_out_purge", err);
  } finally {
    if (reason !== "recovery") deps.replace(url);
  }
}

/** What a tab that hears another tab's sign-out runs (M-TABS): no server call, no announcement, no new cookies used. */
export interface FollowSignOutDeps {
  runCleanups: () => Promise<void>;
  purge: () => Promise<{ failed: string[] }>;
  replace: (url: string) => void;
  /** CLQ-43: as {@link HardSignOutDeps.markDocumentLeaving}: once this tab has left, a late sign-out of it sends no POST either. */
  markDocumentLeaving?: (url: string) => void;
}

/**
 * Another tab signed this device out: drop this tab's state and leave for `/login` (PwaRuntime calls it).
 *
 * Never while this tab runs its own `hardSignOut()` (flaky M-TABS, CI run 51114021405): a sign-out signal can reach the
 * signing-out tab too (another tab's own exit, e.g. its idle timer or session check firing at the same moment), and leaving
 * then aborts this tab's `POST /auth/signout` before the server has revoked the session or deleted the cookies: the device
 * sat on `/login` still holding a live session. The running sign-out hides the page, purges and leaves by itself once its
 * server call (or the local fallback) has ended the session; a sign-out of this tab that starts while this one runs
 * navigates by itself too, so this one does not cut it short either.
 */
export async function followSignOutElsewhere(
  deps: FollowSignOutDeps = {
    runCleanups: () => runCleanups("signout"),
    purge: () => purgeDeviceState(),
    replace: (url) => window.location.replace(url),
    markDocumentLeaving: markBrowserDocumentLeaving,
  },
): Promise<void> {
  if (current) {
    // A "recovery" run (forgot-password, signup) signs out and purges but never navigates: leave once it has finished.
    await leaveAfter(current, deps);
    return;
  }
  try {
    await within(() => deps.runCleanups(), CLEANUP_BUDGET_MS);
    await within(() => deps.purge(), PURGE_TIMEOUT_MS);
  } finally {
    if (current) await leaveAfter(current, deps);
    else {
      deps.markDocumentLeaving?.(SIGN_OUT_TARGET);
      deps.replace(SIGN_OUT_TARGET);
    }
  }
}

/** Lets this tab's running sign-out finish; navigates only when that run will not (a "recovery" run). */
async function leaveAfter(run: { state: RunState; promise: Promise<void> }, deps: FollowSignOutDeps): Promise<void> {
  const navigates = run.state.reason !== "recovery";
  await run.promise.catch(() => undefined);
  if (!navigates) {
    deps.markDocumentLeaving?.(SIGN_OUT_TARGET);
    deps.replace(SIGN_OUT_TARGET);
  }
}

/**
 * True while this tab runs `hardSignOut()`. Other reactions that navigate (the lock redirect, `lib/pwa/lock.ts`) wait for
 * it: leaving now would abort the open `POST /auth/signout`, and the run leaves for `/login` by itself.
 */
export function isSigningOut(): boolean {
  return current !== null || browserDocumentLeaving !== null;
}
