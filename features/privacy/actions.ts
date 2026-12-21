"use server";

import { revalidatePath } from "next/cache";
import { resolveServiceContext } from "@/lib/auth/context";
import { contextFailureToAppError } from "@/lib/commands/context-error";
import type { Result } from "@/lib/errors/app-error";
import { markAction } from "@/lib/observability/db-timing";
import * as service from "./service";
import type { PrivacyDecision } from "./schema";

/**
 * Privacy request actions (V2-13 13-02). Each action authenticates and checks the permission before it reads any input, and derives the
 * clinic and actor from the session (ADR-0005 D1); the commands re-check everything in the database. The owner's decisions (decide, lift,
 * retention) are sensitive actions (fresh role and session liveness from the database).
 */

function revalidate(paths: string[]) {
  for (const path of paths) {
    try {
      revalidatePath(path);
    } catch {
      // Outside a Next.js request (tests) revalidation is a no-op.
    }
  }
}

function patientPath(input: unknown): string[] {
  const id = (input as { patientId?: unknown } | null)?.patientId;
  return typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id) ? [`/patients/${id}`] : [];
}

export async function createPrivacyRequest(
  input: unknown,
  clientRequestId: string
): Promise<Result<{ requestId: string; dueAt: string }>> {
  await markAction("privacy.create_request");
  const resolved = await resolveServiceContext("privacy:request");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await service.createRequest(resolved.ctx, input, clientRequestId);
  if (result.ok) revalidate(["/settings/privacy", ...patientPath(input)]);
  return result;
}

export async function decidePrivacyRequest(
  input: unknown,
  clientRequestId: string
): Promise<Result<{ status: string; decision: PrivacyDecision; cooloffUntil: string | null }>> {
  await markAction("privacy.decide_request");
  const resolved = await resolveServiceContext("privacy:decide", "full", { sensitive: "privacy.decide" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await service.decideRequest(resolved.ctx, input, clientRequestId);
  if (result.ok) revalidate(["/settings/privacy", "/patients"]);
  return result;
}

export async function withdrawPrivacyRequest(input: unknown, clientRequestId: string): Promise<Result<{ status: string }>> {
  await markAction("privacy.withdraw_request");
  const resolved = await resolveServiceContext("privacy:request");
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await service.withdrawRequest(resolved.ctx, input, clientRequestId);
  if (result.ok) revalidate(["/settings/privacy", "/patients"]);
  return result;
}

export async function liftPatientRestriction(input: unknown, clientRequestId: string): Promise<Result<{ restricted: false }>> {
  await markAction("privacy.lift_restriction");
  const resolved = await resolveServiceContext("privacy:decide", "full", { sensitive: "privacy.restriction_lift" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await service.liftRestriction(resolved.ctx, input, clientRequestId);
  if (result.ok) revalidate(["/settings/privacy", ...patientPath(input)]);
  return result;
}

export async function setClinicRetention(input: unknown, clientRequestId: string): Promise<Result<{ clinicalYears: number }>> {
  await markAction("privacy.set_retention");
  const resolved = await resolveServiceContext("privacy:decide", "full", { sensitive: "privacy.retention" });
  if (!resolved.ok) return { ok: false, error: contextFailureToAppError(resolved) };
  const result = await service.setRetention(resolved.ctx, input, clientRequestId);
  if (result.ok) revalidate(["/settings/privacy"]);
  return result;
}
