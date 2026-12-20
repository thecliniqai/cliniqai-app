import "server-only";

import { publicRpc } from "@/features/sharing/public-links";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { bytesToBase64 } from "./png";

/**
 * CLQ-32 "Sign on my phone": the phone page's two calls, through the session-less anon client (no service role). The token is the
 * only authorisation; the database binds it to its clinic and doctor (`signature_capture_info`, `submit_signature_capture`,
 * migration 000212) and answers a status, never an id.
 */

/** The capture token shape: 64 lower-case hex characters (256 random bits). */
export function isCaptureToken(token: unknown): token is string {
  return typeof token === "string" && /^[0-9a-f]{64}$/.test(token);
}

export type CaptureInfo =
  | { status: "ok"; firstName: string | null; expiresAt: string }
  | { status: "used" | "exhausted" | "expired" | "not_found" };

export async function signatureCaptureInfo(token: string): Promise<CaptureInfo> {
  if (!isCaptureToken(token)) return { status: "not_found" };
  const { data, error } = await publicRpc("signature_capture_info", { p_token: token });
  if (error || !data || typeof data !== "object") {
    if (error) log.error({ event: "signature.capture_info.failed", code: errorTag(error), requestId: await getRequestId() });
    return { status: "not_found" };
  }
  const res = data as { status?: unknown; first_name?: unknown; expires_at?: unknown };
  if (res.status === "ok" && typeof res.expires_at === "string") {
    return { status: "ok", firstName: typeof res.first_name === "string" ? res.first_name : null, expiresAt: res.expires_at };
  }
  if (res.status === "used" || res.status === "exhausted" || res.status === "expired") return { status: res.status };
  return { status: "not_found" };
}

export type CaptureSubmit = "ok" | "invalid" | "busy" | "used" | "exhausted" | "expired" | "not_found";

/** Sends the phone's PNG (already checked by the route; `null` = it failed the check, which still counts as an attempt). */
export async function submitSignatureCapture(token: string, png: Uint8Array | null): Promise<CaptureSubmit> {
  if (!isCaptureToken(token)) return "not_found";
  const { data, error } = await publicRpc("submit_signature_capture", { p_token: token, p_png: png ? bytesToBase64(png) : null });
  if (error || !data || typeof data !== "object") {
    if (error) log.error({ event: "signature.capture_submit.failed", code: errorTag(error), requestId: await getRequestId() });
    return "not_found";
  }
  const status = (data as { status?: unknown }).status;
  return status === "ok" || status === "invalid" || status === "busy" || status === "used" || status === "exhausted" || status === "expired"
    ? status
    : "not_found";
}
