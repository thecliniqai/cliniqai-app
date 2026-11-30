import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { ACTIVE_TENANT_COOKIE, createClient } from "@/lib/supabase/server";
import { CONTEXT_COOKIE_NAMES, expiredContextCookie } from "@/lib/auth/context-cookie";
import { serverEnv } from "@/lib/env-server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { isSameOriginRequest } from "@/lib/auth/same-origin";
import { recordAuthEvent } from "@/features/auth/security";

/**
 * `POST /auth/signout` (V2-03 03-12b; AUTH-04b, PWA D-5, T-03-13). Server-side sign-out: the session is revoked at
 * GoTrue (`signOut({ scope })` on the cookie client, so its refresh token stops working), the auth cookies are
 * deleted through the client's `setAll`, and the browser is told to drop its HTTP cache (`Clear-Site-Data: "cache"`)
 * so no page of the signed-out user is served from it afterwards. 303 → `/login`.
 *
 * - POST only: no GET export, so Next answers any other method 405 (a link or prefetch cannot sign anyone out).
 * - Same-origin only (CSRF, `lib/auth/same-origin.ts`): `Origin` equals the `NEXT_PUBLIC_APP_URL` origin or the
 *   browser says `Sec-Fetch-Site: same-origin`; a browser that says the request is cross-site, or a request with
 *   neither signal, gets 403 and nothing is touched (no client is created).
 * - Form field `scope`: `local` (default, this device) or `global` (every device of the user); anything else 400.
 * - No session: still 303 → `/login` (idempotent).
 * - Fetch callers (V2-06 06-09a H-WEBKIT, M-EVERYWHERE): `hardSignOut()` sends the header `x-clinicos-signout: fetch`
 *   and gets JSON, never a redirect: 200 `{ scope, revoked: true }` when GoTrue revoked, 502 `{ scope, revoked: false }`
 *   when it could not (this device's cookies are deleted anyway). WebKit never settles a `redirect: "manual"` fetch of
 *   a 303 carrying `Clear-Site-Data`, so a redirect answer left iPhones on the patient screen.
 * - Form posts (no JavaScript): 303 → `/login`, or `/login?signout=partial` when a `global` revocation failed, so
 *   "Sign out of all devices" never reports a success it did not get.
 *
 * The full PWA "hard sign-out" (cache + IndexedDB wipe, `hardSignOut()`) is V2-06 (PWA-02).
 */

const MODULE = "auth.signout";
/** Same values as `lib/auth/hard-sign-out.ts` (`SIGN_OUT_FETCH_HEADER`/`_VALUE`); restated so the route has no client import. */
const FETCH_HEADER = "x-clinicos-signout";
const FETCH_VALUE = "fetch";
const SIGNED_OUT_HEADERS = { "clear-site-data": '"cache"', "cache-control": "no-store" } as const;
const SCOPES = ["local", "global"] as const;
type Scope = (typeof SCOPES)[number];

function appOrigin(): string | null {
  try {
    return new URL(serverEnv().NEXT_PUBLIC_APP_URL).origin;
  } catch {
    // An environment the schema refuses has no trusted origin; only `Sec-Fetch-Site: same-origin` can pass.
    return null;
  }
}

async function readScope(request: NextRequest): Promise<Scope | null> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("application/x-www-form-urlencoded") && !type.startsWith("multipart/form-data")) return "local";
  let value: FormDataEntryValue | null;
  try {
    value = (await request.formData()).get("scope");
  } catch {
    return null;
  }
  if (value === null || value === "") return "local";
  return SCOPES.find((s) => s === value) ?? null;
}

/** Deletes every Supabase auth cookie on this request (every sign-out, whatever GoTrue answered). */
async function dropAuthCookies(): Promise<void> {
  let store: Awaited<ReturnType<typeof cookies>>;
  try {
    store = await cookies();
  } catch {
    // Outside a request scope (route-level test harnesses) there is no cookie store, so no cookie to delete.
    return;
  }
  for (const { name } of store.getAll()) {
    if (/^sb-[a-z0-9-]+-auth-token(?:-code-verifier)?(?:\.\d+)?$/.test(name)) store.delete(name);
  }
}

function refused(status: 400 | 403): Response {
  return new NextResponse(null, { status, headers: { "cache-control": "no-store" } });
}

export async function POST(request: NextRequest): Promise<Response> {
  const requestId = await getRequestId();

  if (!isSameOriginRequest(request.headers, appOrigin())) {
    log.warn({ event: "auth.signout.refused", requestId, module: MODULE, reason: "cross_origin", status: 403 });
    return refused(403);
  }

  const scope = await readScope(request);
  if (scope === null) {
    log.warn({ event: "auth.signout.refused", requestId, module: MODULE, reason: "invalid_scope", status: 400 });
    return refused(400);
  }

  const supabase = await createClient();
  // V2-11 11-04 (D-10, AUTH §4.5): "Sign out of all devices" writes `auth.sign_out_all` with the session it is about to end
  // (no session: nothing to record). A failed write never holds the sign-out.
  if (scope === "global") {
    try {
      const { data } = await supabase.auth.getClaims();
      const sub = data?.claims?.sub;
      if (typeof sub === "string") {
        await recordAuthEvent("auth.sign_out_all", { userId: sub, aal: typeof data?.claims?.aal === "string" ? data.claims.aal : null }, supabase as never);
      }
    } catch {
      // recorded best effort
    }
  }
  let failed = false;
  try {
    const { error } = await supabase.auth.signOut({ scope });
    if (error) {
      failed = true;
      log.warn({ event: "auth.signout.failed", requestId, module: MODULE, code: errorTag(error) });
    }
  } catch (err) {
    failed = true;
    log.warn({ event: "auth.signout.failed", requestId, module: MODULE, code: errorTag(err) });
  }
  // supabase-js keeps the local session when GoTrue answers with anything but 401/403/404 (or cannot be reached);
  // this device is signed out regardless. 06-09d: always, not only on a failure: the cookie client keeps the session
  // cookies after an Auth answer that is not definitive (`keepSessionCookies`), and a gateway's 404/401 to `/logout`
  // is such an answer although supabase-js reports the sign-out as done.
  await dropAuthCookies();

  const fetchCaller = request.headers.get(FETCH_HEADER) === FETCH_VALUE;
  const status = fetchCaller ? (failed ? 502 : 200) : 303;
  // `status` 502 = this device signed out, GoTrue's revocation failed (the `auth.signout.failed` line above has why).
  log.info({ event: "auth.signout.done", requestId, module: MODULE, reason: scope, status });
  const response = fetchCaller
    ? NextResponse.json({ scope, revoked: !failed }, { status, headers: SIGNED_OUT_HEADERS })
    : new NextResponse(null, {
        status,
        headers: { location: failed && scope === "global" ? "/login?signout=partial" : "/login", ...SIGNED_OUT_HEADERS },
      });
  // 06-09c (M-REMOVED): the clinic this device had open is forgotten on every sign-out, so the next sign-in (the same
  // user after a removal, or another user of this device) never resolves a clinic picked in the ended session.
  if (request.cookies.has(ACTIVE_TENANT_COOKIE)) response.cookies.delete(ACTIVE_TENANT_COOKIE);
  // V2-09d: and so is the signed session context (it is also refused for any other session: it names this one).
  // 09D-01a (S-5): under either name (`__Host-clinic_ctx` on a Secure request, expired with Secure and Path=/).
  for (const name of CONTEXT_COOKIE_NAMES) {
    if (!request.cookies.has(name)) continue;
    const expired = expiredContextCookie(name);
    response.cookies.set(expired.name, expired.value, expired.options);
  }
  return response;
}
