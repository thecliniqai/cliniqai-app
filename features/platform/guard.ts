import "server-only";

import { notFound, redirect, unstable_rethrow } from "next/navigation";
import { getSessionClaims, UnauthenticatedError } from "@/lib/auth/tenant";
import { createClient } from "@/lib/supabase/server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * V2-13c 13C-01 (SUB §9.2, AUTH §4.6; D-1, D-3; T-13C-01): the platform portal's gate.
 *
 * - No session: `/login?next=/platform` (the proxy already sends a signed-out GET there; this covers a client navigation).
 * - A signed-in user who is not an active platform admin: `notFound()` (a 404 like any unknown path: no hint the portal exists).
 * - An admin whose session is not aal2, or who has fewer than {@link REQUIRED_FACTORS} verified TOTP factors: the MFA page
 *   (`/platform/mfa`), where they verify a code or enrol the missing factor.
 * - Otherwise the portal renders. Every `platform.*` RPC checks the admin row and aal2 again in the database (the layout is
 *   routing, the RPC is the control); the two-factor rule lives here (D-3: aal2 needs one factor, the portal needs two).
 */
export const REQUIRED_FACTORS = 2;
export const PLATFORM_HOME = "/platform";
export const PLATFORM_MFA_PATH = "/platform/mfa";
export const PLATFORM_LOGIN_PATH = `/login?next=${encodeURIComponent(PLATFORM_HOME)}`;
/** Where an idle portal session goes: the shared sign-out page ends the session, then sign-in (13C-06a). */
export const PLATFORM_IDLE_PATH = "/platform-signed-out";

export interface PlatformWhoami {
  userId: string;
  email: string | null;
  aal: "aal1" | "aal2";
  verifiedFactors: number;
}

/** `platform.whoami()` as the portal reads it; null for anyone who is not an active admin. */
export function parseWhoami(raw: unknown): { aal: "aal1" | "aal2"; verifiedFactors: number } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.admin !== true) return null;
  const aal = r.aal === "aal2" ? "aal2" : "aal1";
  const verifiedFactors = typeof r.verified_factors === "number" && Number.isInteger(r.verified_factors) ? r.verified_factors : 0;
  return { aal, verifiedFactors };
}

/** Whether the admin may use the portal (aal2 and two verified factors); otherwise the MFA page. */
export function portalReady(who: Pick<PlatformWhoami, "aal" | "verifiedFactors">): boolean {
  return who.aal === "aal2" && who.verifiedFactors >= REQUIRED_FACTORS;
}

/**
 * The signed-in platform admin (any aal), or a redirect to sign-in / a 404. Used by the MFA page and, through
 * {@link requirePlatformPortal}, by every portal page.
 */
export async function requirePlatformAdmin(): Promise<PlatformWhoami> {
  let userId: string;
  let email: string | null;
  try {
    const claims = await getSessionClaims();
    userId = claims.userId;
    email = claims.email;
  } catch (err) {
    unstable_rethrow(err);
    if (err instanceof UnauthenticatedError) redirect(PLATFORM_LOGIN_PATH);
    throw err;
  }
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("platform_whoami");
  if (error) {
    log.warn({ event: "platform.whoami.failed", code: errorTag(error), requestId: await getRequestId() });
    throw new Error("The platform portal could not be loaded.");
  }
  const who = parseWhoami(data);
  if (!who) notFound();
  // 13C-06a (adv M3): the 30-minute idle rule on the server too: a session last seen on the portal more than 30 minutes ago is
  // refused for good (the activity is not refreshed once idle), so a closed tab or a replayed cookie cannot resume it.
  const { data: touched, error: touchError } = await supabase.rpc("platform_touch_session");
  if (touchError) {
    log.warn({ event: "platform.touch_session.failed", code: errorTag(touchError), requestId: await getRequestId() });
    throw new Error("The platform portal could not be loaded.");
  }
  if (touched === "idle") redirect(PLATFORM_IDLE_PATH);
  return { userId, email, ...who };
}

/** A portal page's gate: an admin at aal2 with two verified factors, else the MFA page (or sign-in / 404). */
export async function requirePlatformPortal(): Promise<PlatformWhoami> {
  const who = await requirePlatformAdmin();
  if (!portalReady(who)) redirect(PLATFORM_MFA_PATH);
  return who;
}
