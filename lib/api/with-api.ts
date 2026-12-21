import "server-only";

import { createHash } from "node:crypto";
import type { z } from "zod";
import { apiV1Enabled, apiV1NotFound } from "@/lib/api/enabled";
import { API_ERROR_MESSAGE, API_ERROR_STATUS, type ApiErrorCode } from "@/lib/api/contracts/common";
import { API_OPERATIONS, type ApiOperationId } from "@/lib/api/contracts/resources";
import { createPublicClient } from "@/lib/supabase/server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * V2-12A 12A-05 (D-10): the one entry of every `/api/v1` handler. No service role: the bearer key is hashed here
 * (SHA-256 hex; `api_keys.key_hash` stores the SHA-256 of that hex, 12A-06a H-1) and handed with the validated input to one anon-granted SECURITY
 * DEFINER RPC through the cookieless anon client; the RPC authenticates the key, checks the scope, the clinic's access
 * level and API switch, the rate limits and the Idempotency-Key, and does the work in one round trip. This module maps
 * the RPC's `{ ok, data } | { ok: false, code }` answer to the fixed HTTP status and text of the code; the success body
 * is parsed with the operation's response schema, so nothing outside the published contract leaves.
 */

const KEY_PATTERN = /^clq_live_[0-9a-f]{48}$/;
const NO_STORE = { "Cache-Control": "private, no-store" } as const;

type RpcAnswer = { ok: true; data: unknown; replayed?: boolean } | { ok: false; code: string; replayed?: boolean };

export function apiErrorResponse(code: ApiErrorCode): Response {
  const headers: Record<string, string> = { ...NO_STORE };
  if (code === "RATE_LIMITED") headers["Retry-After"] = "60";
  return Response.json({ error: { code, message: API_ERROR_MESSAGE[code] } }, { status: API_ERROR_STATUS[code], headers });
}

/** The SHA-256 hex of a well-formed bearer key, or null (a malformed header never reaches the database). */
export function bearerKeyHash(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  if (!KEY_PATTERN.test(token)) return null;
  return createHash("sha256").update(token).digest("hex");
}

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(API_ERROR_STATUS, value);
}

/** Query parameters as a plain object (a repeated name keeps its first value). */
export function queryObject(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of new URL(req.url).searchParams) if (!(k in out)) out[k] = v;
  return out;
}

/** The parsed JSON body, or undefined when the body is not JSON. */
export async function jsonBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

/**
 * Runs one API operation: the switch, the key's shape, the Idempotency-Key header of a write, the RPC, the answer.
 * `parse` validates the request (null = 422 before the database is called).
 */
export async function withApi<Op extends ApiOperationId>(
  req: Request,
  operation: Op,
  parse: () => Promise<{ rpc: string; args: Record<string, unknown> } | null>,
): Promise<Response> {
  if (!apiV1Enabled()) return apiV1NotFound();
  const keyHash = bearerKeyHash(req);
  if (!keyHash) return apiErrorResponse("INVALID_KEY");

  const op = API_OPERATIONS[operation];
  let idempotencyKey: string | null = null;
  if (op.idempotent) {
    idempotencyKey = req.headers.get("idempotency-key");
    if (!idempotencyKey || idempotencyKey.length > 255 || !/^[\x21-\x7e]+$/.test(idempotencyKey)) {
      return apiErrorResponse("VALIDATION_FAILED");
    }
  }

  const call = await parse();
  if (!call) return apiErrorResponse("VALIDATION_FAILED");

  const args: Record<string, unknown> = { p_key_hash: keyHash, ...call.args };
  if (op.idempotent) args.p_idempotency_key = idempotencyKey;

  const db = createPublicClient();
  // The RPC names are a closed set (the route files); the generated types do not narrow a computed name.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (db.rpc as any)(call.rpc, args);
  if (error || !data || typeof data !== "object") {
    log.error({ event: "api.v1.failed", requestId: (await getRequestId()) ?? undefined, code: errorTag(error) });
    return apiErrorResponse("INTERNAL");
  }
  const answer = data as RpcAnswer;
  const replayHeader: Record<string, string> = answer.replayed ? { "Idempotent-Replayed": "true" } : {};
  if (!answer.ok) {
    // 12A-06a M-1: the platform switch in the database (platform_settings.api_v1_enabled) is off: the same 404 as the env switch.
    if (answer.code === "API_DISABLED") return apiV1NotFound();
    const code = isApiErrorCode(answer.code) ? answer.code : "INTERNAL";
    const res = apiErrorResponse(code);
    for (const [k, v] of Object.entries(replayHeader)) res.headers.set(k, v);
    return res;
  }

  const body = (op.response as z.ZodType).safeParse({ data: answer.data });
  if (!body.success) {
    log.error({ event: "api.v1.failed", requestId: (await getRequestId()) ?? undefined, reason: "response_contract" });
    return apiErrorResponse("INTERNAL");
  }
  return Response.json(body.data, { status: op.successStatus, headers: { ...NO_STORE, ...replayHeader } });
}
