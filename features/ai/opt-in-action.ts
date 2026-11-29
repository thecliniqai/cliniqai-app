"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { resolveServiceContext } from "@/lib/auth/context";
import { mapDbError } from "@/lib/db/errors";
import { AI_TERMS_VERSION } from "@/lib/integrations/ai/terms";
import { errorTag, log } from "@/lib/log";
import { markAction } from "@/lib/observability/db-timing";

/**
 * The owner's AI opt-in (12B-PLAN 12B-02, D-9; AI_STRATEGY §4.6 "Owner opt-in", C48). Owner of the active clinic at `full` access only: the
 * action refuses any other role before the database does (`set_ai_opt_in` refuses again, 42501 AI_OPT_IN_OWNER_ONLY, and audits each change).
 * Turning on stores the accepted terms version `AI_TERMS_VERSION` (never caller input). Sensitive action: liveness and role from the database.
 */
const optInSchema = z.object({ enabled: z.boolean() }).strict();

export type AiOptInResult = { ok: true; enabled: boolean } | { ok: false; message: string };

const OWNER_ONLY = "Only the clinic owner can turn AI drafting on or off.";
const FAILED = "Could not change the AI setting. Try again.";

export async function setAiOptIn(input: unknown): Promise<AiOptInResult> {
  await markAction("ai.set_ai_opt_in");
  const resolved = await resolveServiceContext(undefined, undefined, { sensitive: "ai.opt_in" });
  // The guard's fixed texts (signed out, locked, no membership); a non-owner is refused below.
  if (!resolved.ok) return { ok: false, message: resolved.reason === "forbidden" ? OWNER_ONLY : resolved.error };
  if (resolved.ctx.role !== "owner") return { ok: false, message: OWNER_ONLY };
  const parsed = optInSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: FAILED };

  const { ctx } = resolved;
  const { error } = await ctx.db.rpc("set_ai_opt_in", {
    p_tenant: ctx.tenantId,
    p_enabled: parsed.data.enabled,
    p_terms_version: AI_TERMS_VERSION,
  });
  if (error) {
    const mapped = mapDbError(error);
    if (mapped.code === "FORBIDDEN") return { ok: false, message: OWNER_ONLY };
    log.error({ event: "ai.opt_in_failed", code: errorTag(error) });
    return { ok: false, message: FAILED };
  }
  revalidatePath("/settings/ai");
  return { ok: true, enabled: parsed.data.enabled };
}
