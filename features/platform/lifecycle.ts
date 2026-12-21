"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getSessionClaims, UnauthenticatedError } from "@/lib/auth/tenant";
import { markAction } from "@/lib/observability/db-timing";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { parseWhoami, portalReady } from "./guard";

/**
 * V2-13c 13C-04 (SUB-07, SUB §9.3 data lifecycle queue; D-9; T-13C-04): the lifecycle queue's actions. Guard kind `platform`: the
 * caller from the cookie session, an active admin through `platform_whoami` (and aal2 + two factors, as the portal); every write is a
 * `platform.*` definer behind a caller-bound entry (actor rule, aal2, audit). Irreversible work never runs here: approval only marks a
 * batch; the tenant.lifecycle job purges it after the batch's fresh backup.
 */
export type LifecycleResult<T = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; code: "unauthenticated" | "forbidden" | "invalid_input" | "refused" | "unavailable"; message?: string };

type Failure = Extract<LifecycleResult, { ok: false }>;
const fail = (code: Failure["code"], message?: string): Failure => ({ ok: false, code, ...(message ? { message } : {}) });

const REFUSALS: Record<string, string> = {
  NOTHING_TO_PURGE: "No clinic is due for purge.",
  PURGE_CONFIRMATION_MISMATCH: "The confirmation text does not match.",
  PURGE_PRECONDITIONS: "Some clinics have no completed pre-purge notices or no export offered. Give an override reason to go ahead.",
  PURGE_TENANT_NOT_ELIGIBLE: "A clinic in this batch is no longer due for purge (renewed or changed). Run a new dry run.",
  PURGE_DRY_RUN_STALE: "This dry run is older than 7 days. Run a new dry run.",
  PURGE_BATCH_STATE_INVALID: "This batch can no longer be changed.",
  PURGE_BATCH_NOT_FOUND: "This batch no longer exists.",
};

async function admin(): Promise<Failure | null> {
  try {
    await getSessionClaims();
  } catch (err) {
    return err instanceof UnauthenticatedError ? fail("unauthenticated") : fail("unavailable");
  }
  const { data, error } = await (await createClient()).rpc("platform_whoami");
  if (error) return fail("unavailable");
  const who = parseWhoami(data);
  if (!who || !portalReady(who)) return fail("forbidden");
  return null;
}

async function failed(event: `${string}.${string}`, error: { message?: string; code?: string }): Promise<Failure> {
  const known = error.message ? REFUSALS[error.message] : undefined;
  if (known) return fail("refused", known);
  if (error.code === "42501") return fail("forbidden");
  if (error.message === "INPUT_INVALID") return fail("invalid_input");
  log.warn({ event, code: errorTag(error), requestId: await getRequestId() });
  return fail("unavailable");
}

const reason = z.string().trim().min(3).max(500);

export async function purgeDryRunAction(): Promise<LifecycleResult<{ batchId: string; tenants: number }>> {
  await markAction("platform.purge_dry_run_action");
  const refused = await admin();
  if (refused) return refused;
  const { data, error } = await (await createClient()).rpc("platform_purge_dry_run", {});
  if (error) return failed("platform.purge_dry_run.failed", error);
  const out = data as { batch_id?: string; tenants?: number } | null;
  revalidatePath("/platform/lifecycle");
  return { ok: true, batchId: String(out?.batch_id ?? ""), tenants: Number(out?.tenants ?? 0) };
}

export async function approvePurgeAction(input: unknown): Promise<LifecycleResult> {
  await markAction("platform.approve_purge_action");
  const refused = await admin();
  if (refused) return refused;
  const parsed = z
    .object({ batchId: z.string().uuid(), confirm: z.string().max(40), reason, override: z.string().trim().max(500).optional() })
    .safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_approve_purge", {
    p_batch: parsed.data.batchId,
    p_confirm: parsed.data.confirm,
    p_reason: parsed.data.reason,
    p_override_reason: (parsed.data.override || null) as never,
  });
  if (error) return failed("platform.approve_purge.failed", error);
  revalidatePath("/platform/lifecycle");
  return { ok: true };
}

export async function cancelPurgeBatchAction(input: unknown): Promise<LifecycleResult> {
  await markAction("platform.cancel_purge_batch_action");
  const refused = await admin();
  if (refused) return refused;
  const parsed = z.object({ batchId: z.string().uuid(), reason }).safeParse(input);
  if (!parsed.success) return fail("invalid_input");
  const { error } = await (await createClient()).rpc("platform_cancel_purge_batch", { p_batch: parsed.data.batchId, p_reason: parsed.data.reason });
  if (error) return failed("platform.cancel_purge_batch.failed", error);
  revalidatePath("/platform/lifecycle");
  return { ok: true };
}

export async function runLifecycleNowAction(): Promise<LifecycleResult> {
  await markAction("platform.run_lifecycle_now_action");
  const refused = await admin();
  if (refused) return refused;
  const { error } = await (await createClient()).rpc("platform_run_lifecycle_now");
  if (error) return failed("platform.run_lifecycle_now.failed", error);
  return { ok: true };
}
