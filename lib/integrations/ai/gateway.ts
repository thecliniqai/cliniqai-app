import "server-only";

import type { ServiceContext } from "@/lib/auth/context";
import { mapDbError } from "@/lib/db/errors";
import { errorTag, log } from "@/lib/log";
import { enforce } from "@/lib/rate-limit/limit";
import { AI_CALL_TIMEOUT_S, AI_SCRIBE_MAX_INPUT_CHARS, AI_SCRIBE_MAX_OUTPUT_TOKENS, aiConfig, costEstimatePaise } from "./config";
import { buildScribeContext } from "./context";
import { AiGatewayError, gateCodeToFailure, reserveReasonToFailure, type AiFailureCode } from "./errors";
import { postCheck, type CheckedItem } from "./post-checks";
import { SCRIBE_PROMPT_VERSION, SCRIBE_SYSTEM_PROMPT, notesOfBlock, scribeUserBlock } from "./prompts/scribe.v1";
import { AiProviderError, type AiProvider } from "./provider";
import { pseudonymise, restore } from "./pseudonymise";
import { scribeOutputSchema } from "./schemas/scribe.v1";
import { createVertexProvider } from "./vertex";

/**
 * This deploy's provider (the one Vertex adapter from the env configuration), or null when AI is off. 12B-05a (adversarial L-2): callers get the
 * provider only through here and hand it straight back to `generateScribe`; ESLint keeps `./vertex` inside lib/integrations/ai/**.
 */
export function deployProvider(): AiProvider | null {
  const config = aiConfig();
  return config ? createVertexProvider(config) : null;
}

/**
 * The AI gateway: the one path from the app to an LLM (AI_STRATEGY §4.1; 12B-PLAN 12B-01 step 4). ESLint allows the AI SDK only under
 * lib/integrations/ai/**, and only this module calls a provider. The steps, in order (the numbers of AI §4.1):
 *
 *   1 permission          the caller's action resolved the context with consultations:edit (the database gate checks it again)
 *   2 entitlement + 3 kill the deploy switch (no provider configured = killed), then `ai_preflight` (000091/000092): the platform flag,
 *                         `has_entitlement` (subscription state, plan or trial, override), the owner's opt-in, the patient's objection, quota
 *   4 context             server-built from the visit (INVOKER read); refuses an objected patient and a sealed record
 *   5 quota + rate limit  `ai.user` 10/min and `ai.tenant` 60/min (12A limiter, fail closed), then `ai_reserve` for this visit (expires at the
 *                         call timeout + 30 s)
 *   6 pseudonymise        mandatory, over the whole user block; a 10+ digit run blocks (recorded `pii_blocked`, no provider call)
 *   7 provider            Vertex asia-south1 only, aborted at the reserved timeout
 *   8 validate + checks   zod schema (no repair) + post-checks (grounding, examination marker, drugs in advice)
 *   9 re-check            `ai_preflight` again: anything but ok/over_quota (the own reservation counts) discards the draft and releases
 *  10 reidentify          placeholders back for display only
 *  11 record + commit     `ai_record_call`: the metadata row and the unit in one transaction; a reservation that expired meanwhile
 *                         (AI_RESERVATION_EXPIRED) discards the draft (05b hand-off)
 *
 * Nothing the provider or the caller wrote is logged: events carry the call id and an error class only (AI §4.7).
 */

export const SCRIBE_FEATURE = "ai.scribe";

export interface ScribeDraftItem {
  text: string;
  sourceSpan: string;
  /** Advice naming a medicine the doctor wrote: shown with "move to Rx". */
  moveToRx: boolean;
}

export interface ScribeDraft {
  callId: string;
  model: string;
  promptVersion: string;
  complaints: ScribeDraftItem[];
  examination: ScribeDraftItem[];
  advice: ScribeDraftItem[];
  diagnosisAsWritten: ScribeDraftItem[];
  fabricationDrops: number;
}

export type ScribeResult = { ok: true; draft: ScribeDraft } | { ok: false; code: AiFailureCode };

export interface GatewayDeps {
  /** The provider for this deploy, or null when AI is off (AI_ENABLED false): the deploy-level kill switch. */
  provider: AiProvider | null;
  /** The provider call's abort deadline in ms (default: the reserved timeout). Tests shorten it. */
  timeoutMs?: number;
}

type Rpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
const rpcOf = (ctx: ServiceContext): Rpc => ctx.db.rpc.bind(ctx.db) as unknown as Rpc;

async function preflight(ctx: ServiceContext, visitId: string): Promise<string | null> {
  const { data, error } = await rpcOf(ctx)("ai_preflight", { p_feature: SCRIBE_FEATURE, p_visit_id: visitId });
  if (error) {
    log.error({ event: "ai.preflight_failed", code: errorTag(error) });
    return null;
  }
  return typeof data === "string" ? data : null;
}

interface CallRecord {
  status: "ok" | "invalid_output" | "provider_error" | "timeout" | "pii_blocked" | "discarded" | "expired";
  errorClass?: string;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  fabricationDrops?: number;
}

async function recordCall(
  ctx: ServiceContext,
  reservation: string,
  visitId: string,
  model: string,
  rec: CallRecord,
): Promise<{ callId: string | null; expired: boolean }> {
  const { data, error } = await rpcOf(ctx)("ai_record_call", {
    p_reservation: reservation,
    p_visit_id: visitId,
    p_feature: SCRIBE_FEATURE,
    p_model: model,
    p_prompt_version: SCRIBE_PROMPT_VERSION,
    p_status: rec.status,
    p_error_class: rec.errorClass ?? null,
    p_input_tokens: rec.inputTokens ?? 0,
    p_output_tokens: rec.outputTokens ?? 0,
    p_latency_ms: rec.latencyMs ?? 0,
    p_fabrication_drops: rec.fabricationDrops ?? 0,
    p_cost_estimate_paise: costEstimatePaise(model, rec.inputTokens ?? 0, rec.outputTokens ?? 0),
  });
  if (error) {
    const mapped = mapDbError(error);
    if (mapped.reason === "AI_RESERVATION_EXPIRED") return { callId: null, expired: true };
    log.error({ event: "ai.record_failed", code: errorTag(error) });
    return { callId: null, expired: false };
  }
  const callId = (data as { call_id?: unknown } | null)?.call_id;
  return { callId: typeof callId === "string" ? callId : null, expired: false };
}

function toItems(items: CheckedItem[], restoreMap: Record<string, string>): ScribeDraftItem[] {
  return items.map((i) => ({ text: restore(i.text, restoreMap), sourceSpan: restore(i.source_span, restoreMap), moveToRx: i.moveToRx }));
}

export async function generateScribe(
  ctx: ServiceContext,
  input: { visitId: string; shorthand: string },
  deps: GatewayDeps,
): Promise<ScribeResult> {
  const shorthand = input.shorthand.trim();
  if (!shorthand || shorthand.length > AI_SCRIBE_MAX_INPUT_CHARS) return { ok: false, code: "could_not_draft" };

  // 3 (deploy level): AI off for this deploy → no database work, no provider.
  const provider = deps.provider;
  if (!provider) return { ok: false, code: "killed" };

  // 2 + 3 (platform flag) + the cheap refusals (opt-in, objection, quota) before any context read.
  const gate = await preflight(ctx, input.visitId);
  if (gate === null) return { ok: false, code: "unavailable" };
  const refused = gateCodeToFailure(gate);
  if (refused) return { ok: false, code: refused };

  // 4: the context from the visit (refuses an objected patient and a sealed record).
  let context;
  try {
    context = await buildScribeContext(ctx, input.visitId);
  } catch (err) {
    if (err instanceof AiGatewayError) return { ok: false, code: err.code };
    log.error({ event: "ai.context_failed", code: errorTag(err) });
    return { ok: false, code: "unavailable" };
  }

  // 5: rate limits (fail closed), then the reservation tied to this visit.
  for (const policy of ["ai.user", "ai.tenant"] as const) {
    const decision = await enforce(ctx.db, policy);
    if (!decision.ok) return { ok: false, code: "rate_limited" };
  }
  const reserved = await rpcOf(ctx)("ai_reserve", { p_feature: SCRIBE_FEATURE, p_visit_id: input.visitId, p_timeout_s: AI_CALL_TIMEOUT_S });
  if (reserved.error || typeof reserved.data !== "string") {
    const mapped = reserved.error ? mapDbError(reserved.error) : null;
    if (!mapped?.reason?.startsWith("AI_")) log.error({ event: "ai.reserve_failed", code: errorTag(reserved.error) });
    return { ok: false, code: reserveReasonToFailure(mapped?.reason) };
  }
  const reservation = reserved.data;

  try {
    // 6: pseudonymise the whole user block (context and notes); a surviving 10+ digit run blocks the call.
    const pseudo = pseudonymise(scribeUserBlock(context.contextLine, shorthand), context.known);
    if (pseudo.blocked) {
      await recordCall(ctx, reservation, input.visitId, provider.model, { status: "pii_blocked", errorClass: "digit_run" });
      return { ok: false, code: "pii_blocked" };
    }

    // 7: the provider, aborted at the reserved timeout.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? AI_CALL_TIMEOUT_S * 1000);
    const started = Date.now();
    let raw;
    try {
      raw = await provider.generateStructured({
        schema: scribeOutputSchema,
        system: SCRIBE_SYSTEM_PROMPT,
        input: { kind: "text", text: pseudo.text },
        signal: controller.signal,
        maxOutputTokens: AI_SCRIBE_MAX_OUTPUT_TOKENS,
      });
    } catch (err) {
      const kind = err instanceof AiProviderError ? err.kind : "unavailable";
      const status = kind === "timeout" ? "timeout" : kind === "invalid_output" ? "invalid_output" : "provider_error";
      await recordCall(ctx, reservation, input.visitId, provider.model, { status, errorClass: kind, latencyMs: Date.now() - started });
      log.warn({ event: "ai.provider_failed", reason: kind });
      return { ok: false, code: status === "invalid_output" ? "could_not_draft" : "unavailable" };
    } finally {
      clearTimeout(timer);
    }
    const latencyMs = Date.now() - started;
    const usage = { inputTokens: raw.inputTokens, outputTokens: raw.outputTokens, latencyMs };

    // 8: schema (no repair, no fallback) and the post-checks against what the provider saw.
    const parsed = scribeOutputSchema.safeParse(raw.object);
    if (!parsed.success) {
      await recordCall(ctx, reservation, input.visitId, provider.model, { status: "invalid_output", errorClass: "schema", ...usage });
      return { ok: false, code: "could_not_draft" };
    }
    // 12B-05a (review 1): grounded against the doctor's notes only, never the context line (a span from the context is not the doctor's).
    const checked = postCheck(parsed.data, notesOfBlock(pseudo.text));

    // 9: the state may have flipped mid-call (kill switch, entitlement, opt-in, objection): discard and release.
    const again = await preflight(ctx, input.visitId);
    if (again !== "ok" && again !== "over_quota") {
      await recordCall(ctx, reservation, input.visitId, provider.model, { status: "discarded", errorClass: "recheck", ...usage, fabricationDrops: checked.fabricationDrops });
      return { ok: false, code: gateCodeToFailure(again) ?? "unavailable" };
    }

    // 11: the row and the unit together; an expired reservation discards the draft (its quota already came back at expiry).
    const recorded = await recordCall(ctx, reservation, input.visitId, provider.model, { status: "ok", ...usage, fabricationDrops: checked.fabricationDrops });
    if (recorded.expired) {
      await recordCall(ctx, reservation, input.visitId, provider.model, { status: "expired", errorClass: "reservation_expired", ...usage });
      return { ok: false, code: "unavailable" };
    }
    if (!recorded.callId) return { ok: false, code: "unavailable" };

    // 10: identifiers back for display (never sent anywhere).
    return {
      ok: true,
      draft: {
        callId: recorded.callId,
        model: provider.model,
        promptVersion: SCRIBE_PROMPT_VERSION,
        complaints: toItems(checked.complaints, pseudo.restoreMap),
        examination: toItems(checked.examination, pseudo.restoreMap),
        advice: toItems(checked.advice, pseudo.restoreMap),
        diagnosisAsWritten: toItems(checked.diagnosis_as_written, pseudo.restoreMap),
        fabricationDrops: checked.fabricationDrops,
      },
    };
  } catch (err) {
    // Anything unexpected after the reservation: release it (a row records the failure class), answer unavailable.
    log.error({ event: "ai.gateway_failed", code: errorTag(err) });
    await recordCall(ctx, reservation, input.visitId, provider.model, { status: "provider_error", errorClass: "internal" }).catch(() => undefined);
    return { ok: false, code: "unavailable" };
  }
}
