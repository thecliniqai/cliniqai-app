"use server";

import { z } from "zod";
import { resolveServiceContext } from "@/lib/auth/context";
import { aiConfig } from "@/lib/integrations/ai/config";
import { aiFailureMessage, type AiFailureCode } from "@/lib/integrations/ai/errors";
import { generateScribe, type ScribeDraft } from "@/lib/integrations/ai/gateway";
import { createVertexProvider } from "@/lib/integrations/ai/vertex";
import { errorTag, log } from "@/lib/log";
import { markAction } from "@/lib/observability/db-timing";

/**
 * The AI Scribe's one entry point (12B-PLAN 12B-03; AI_STRATEGY §4.1, §4.3). The client sends `{visitId, shorthand}` only (strict: any other
 * field is refused); the context, the tenant and the actor come from the session and the visit. The draft is returned to the browser and kept
 * in component memory; nothing is written to the record here (Rule H1: only the doctor's accept, through save_consultation_draft).
 *
 * Sensitive action (09D-01a list: every AI gateway entry point): the session's liveness and the membership come from the database.
 */
const scribeInputSchema = z
  .object({
    visitId: z.guid(),
    shorthand: z.string().min(1).max(4000),
  })
  .strict();

export type ScribeActionResult =
  | { ok: true; draft: ScribeDraft }
  | { ok: false; code: AiFailureCode; message: string };

function fail(code: AiFailureCode, owner: boolean): ScribeActionResult {
  return { ok: false, code, message: aiFailureMessage(code, owner ? "owner" : "other") };
}

export async function generateScribeDraft(input: unknown): Promise<ScribeActionResult> {
  await markAction("ai.generate_scribe_draft");
  const resolved = await resolveServiceContext("consultations:edit", "full", { sensitive: "ai.scribe.generate" });
  if (!resolved.ok) {
    const code: AiFailureCode = resolved.reason === "locked" ? "locked" : resolved.reason === "forbidden" ? "forbidden" : "unavailable";
    // A signed-out caller gets the guard's own fixed text (the client's sign-out handling keys on it).
    return resolved.reason === "unauthenticated" ? { ok: false, code, message: resolved.error } : fail(code, false);
  }
  const owner = resolved.ctx.role === "owner";
  const parsed = scribeInputSchema.safeParse(input);
  if (!parsed.success) return fail("could_not_draft", owner);
  try {
    const config = aiConfig();
    const result = await generateScribe(resolved.ctx, parsed.data, { provider: config ? createVertexProvider(config) : null });
    return result.ok ? result : fail(result.code, owner);
  } catch (err) {
    // Never the error object: it may carry clinical text.
    log.error({ event: "ai.scribe_action.failed", code: errorTag(err) });
    return fail("unavailable", owner);
  }
}
