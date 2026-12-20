"use server";

import { createHash } from "node:crypto";
import QRCode from "qrcode";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { resolveServiceContext, type ServiceContext } from "@/lib/auth/context";
import { recentAuthRefusalAfterDb, requireRecentAuth } from "@/lib/auth/recent-auth";
import { serverEnv } from "@/lib/env-server";
import { hasRole } from "@/lib/permissions";
import { errorTag, log } from "@/lib/log";
import { markAction } from "@/lib/observability/db-timing";
import { base64ToBytes, bytesToBase64, inspectSignaturePng, signaturePngMessage } from "./png";
import { byteaToBytes, SIGNATURE_BUCKET } from "./shared";

/**
 * CLQ-32 PR 1: the doctor's own signature (plan "Signature storage", "Sign on my phone"; PO D2, D3, D4, D6). Every action resolves the
 * membership from the session, then refuses anyone who does not hold the doctor role in the active clinic (an owner or admin cannot
 * set another member's signature: no action takes a user or clinic, and the database commands act only for `auth.uid()`). The
 * database repeats the doctor-only rule (`SIGNATURE_DOCTOR_ONLY`, migration 000212).
 *
 * - stage: a processed upload or drawing (base64 PNG, re-checked here and in the database) into the pending slot. Never active.
 * - start capture: a one-time token for "Sign on my phone"; the answer carries the link and its QR code (SVG, `qrcode`, no network).
 * - capture status: the pending image that came from that capture, if any (the desktop polls it every 2 s).
 * - activate: the pending image (exactly the previewed one, by SHA-256) becomes the active signature. Sensitive, then recent
 *   authentication (D3: the password re-check, or a fresh authenticator code for TOTP users) before any write; the database command
 *   checks it again. The image is uploaded write-once by the doctor's own session at `<tenant>/<doctor>/sig_v<n>.png`.
 * - remove, discard pending, "Print my signature too".
 */

const DOCTOR_ONLY = "Only a doctor can set their own signature.";
const FAILED = "Could not save the signature. Try again.";

export type SignatureFailure = { ok: false; message: string; code?: "recent_auth_required" };

type DoctorContext = { ok: true; ctx: ServiceContext } | SignatureFailure;

async function doctorContext(): Promise<DoctorContext> {
  const resolved = await resolveServiceContext();
  if (!resolved.ok) return { ok: false, message: resolved.reason === "forbidden" ? DOCTOR_ONLY : resolved.error };
  if (!hasRole(resolved.ctx.roles, "doctor")) return { ok: false, message: DOCTOR_ONLY };
  return { ok: true, ctx: resolved.ctx };
}

function dbRefusal(error: { message?: string } | null): string {
  switch (error?.message) {
    case "SIGNATURE_DOCTOR_ONLY":
      return DOCTOR_ONLY;
    case "SIGNATURE_PNG_INVALID":
      return signaturePngMessage("not_png");
    case "SIGNATURE_RATE_LIMITED":
      return "Too many QR codes in the last hour. Try again later, or upload a photo instead.";
    case "SIGNATURE_NOT_PENDING":
      return "There is no new signature to use. Upload or draw it again.";
    case "SIGNATURE_PENDING_CHANGED":
      return "The signature changed since you saw it. Check the new one and try again.";
    default:
      return FAILED;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Stage (upload or drawing)
// ---------------------------------------------------------------------------------------------------------------------------------

const stageSchema = z.object({ png: z.string().min(1).max(204_800), source: z.enum(["upload", "draw"]) }).strict();

export type StageSignatureResult = { ok: true; sha256: string; width: number; height: number } | SignatureFailure;

export async function stageSignatureAction(input: unknown): Promise<StageSignatureResult> {
  await markAction("signature.stage");
  const guard = await doctorContext();
  if (!guard.ok) return guard;
  const parsed = stageSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: signaturePngMessage("not_png") };
  const bytes = base64ToBytes(parsed.data.png);
  const check = bytes ? inspectSignaturePng(bytes) : ({ ok: false, reason: "not_png" } as const);
  if (!check.ok) return { ok: false, message: signaturePngMessage(check.reason) };

  const { data, error } = await guard.ctx.db.rpc("stage_doctor_signature", { p_png: parsed.data.png, p_source: parsed.data.source });
  const row = (data ?? null) as { sha256?: unknown; width?: unknown; height?: unknown } | null;
  if (error || typeof row?.sha256 !== "string") {
    if (error && error.message !== "SIGNATURE_DOCTOR_ONLY" && error.message !== "SIGNATURE_PNG_INVALID") {
      log.error({ event: "signature.stage_failed", code: errorTag(error) });
    }
    return { ok: false, message: dbRefusal(error) };
  }
  return { ok: true, sha256: row.sha256, width: Number(row.width), height: Number(row.height) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// "Sign on my phone"
// ---------------------------------------------------------------------------------------------------------------------------------

export type StartCaptureResult = { ok: true; captureId: string; url: string; qrDataUrl: string; expiresAt: string } | SignatureFailure;

export async function startSignatureCaptureAction(): Promise<StartCaptureResult> {
  await markAction("signature.start_capture");
  const guard = await doctorContext();
  if (!guard.ok) return guard;
  const { data, error } = await guard.ctx.db.rpc("start_signature_capture");
  const row = (data ?? null) as { capture_id?: unknown; token?: unknown; expires_at?: unknown } | null;
  if (error || typeof row?.token !== "string" || typeof row.capture_id !== "string" || typeof row.expires_at !== "string") {
    if (error?.message !== "SIGNATURE_RATE_LIMITED" && error?.message !== "SIGNATURE_DOCTOR_ONLY") {
      log.error({ event: "signature.start_capture_failed", code: error ? errorTag(error) : "result_shape" });
    }
    return { ok: false, message: dbRefusal(error) };
  }
  const url = `${serverEnv().NEXT_PUBLIC_APP_URL.replace(/\/+$/, "")}/s/${row.token}`;
  const svg = await QRCode.toString(url, { type: "svg", errorCorrectionLevel: "M", margin: 2, color: { dark: "#111111", light: "#ffffff" } });
  return {
    ok: true,
    captureId: row.capture_id,
    url,
    qrDataUrl: `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`,
    expiresAt: row.expires_at,
  };
}

const captureSchema = z.object({ captureId: z.string().uuid() }).strict();

export type PendingPreview = { sha256: string; width: number; height: number; dataUrl: string; source: "upload" | "draw" | "phone" };
export type CaptureStatusResult = { ok: true; pending: PendingPreview | null } | SignatureFailure;

/** The pending image that the given capture delivered (the phone uploaded), or null while it has not. */
export async function signatureCaptureStatusAction(input: unknown): Promise<CaptureStatusResult> {
  const guard = await doctorContext();
  if (!guard.ok) return guard;
  const parsed = captureSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: FAILED };
  const { ctx } = guard;
  const { data, error } = await ctx.db
    .from("doctor_signature_pending")
    .select("png, sha256, width, height, source")
    .eq("tenant_id", ctx.tenantId)
    .eq("user_id", ctx.userId)
    .eq("capture_id", parsed.data.captureId)
    .maybeSingle();
  if (error) {
    log.warn({ event: "signature.capture_status_failed", code: errorTag(error) });
    return { ok: false, message: FAILED };
  }
  return { ok: true, pending: data ? toPreview(data) : null };
}

function toPreview(row: { png: unknown; sha256: string; width: number; height: number; source: string }): PendingPreview | null {
  const bytes = byteaToBytes(row.png);
  if (!bytes) return null;
  return {
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    dataUrl: `data:image/png;base64,${bytesToBase64(bytes)}`,
    source: row.source === "phone" || row.source === "draw" ? row.source : "upload",
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Activate (D3: recent authentication)
// ---------------------------------------------------------------------------------------------------------------------------------

const activateSchema = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

export type ActivateSignatureResult = { ok: true; version: number } | SignatureFailure;

/** The next free version: above the last activated one and above any object already in the doctor's folder. */
async function nextVersion(ctx: ServiceContext): Promise<number | null> {
  const [rows, objects] = await Promise.all([
    ctx.db.from("doctor_signatures").select("version").eq("tenant_id", ctx.tenantId).eq("user_id", ctx.userId).order("version", { ascending: false }).limit(1),
    ctx.db.storage.from(SIGNATURE_BUCKET).list(`${ctx.tenantId}/${ctx.userId}`, { limit: 1000 }),
  ]);
  if (rows.error || objects.error) return null;
  let max = rows.data?.[0]?.version ?? 0;
  for (const o of objects.data ?? []) {
    const m = /^sig_v([1-9][0-9]{0,8})\.png$/.exec(o.name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

export async function activateSignatureAction(input: unknown): Promise<ActivateSignatureResult> {
  await markAction("signature.activate");
  const resolved = await resolveServiceContext(undefined, undefined, { sensitive: "signature.activate" });
  if (!resolved.ok) return { ok: false, message: resolved.reason === "forbidden" ? DOCTOR_ONLY : resolved.error };
  // D3: the password re-check comes first (the registry gate: nothing of the body runs without it), then the doctor-only rule (D6).
  const recent = await requireRecentAuth("signature.activate", "sensitive");
  if (!recent.ok) {
    return recent.reason === "RECENT_AUTH_REQUIRED" ? { ok: false, message: recent.error, code: "recent_auth_required" } : { ok: false, message: recent.error };
  }
  const { ctx } = resolved;
  if (!hasRole(ctx.roles, "doctor")) return { ok: false, message: DOCTOR_ONLY };
  const parsed = activateSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: FAILED };

  const { data: pending, error: readError } = await ctx.db
    .from("doctor_signature_pending")
    .select("png, sha256")
    .eq("tenant_id", ctx.tenantId)
    .eq("user_id", ctx.userId)
    .maybeSingle();
  if (readError) {
    log.error({ event: "signature.activate_read_failed", code: errorTag(readError) });
    return { ok: false, message: FAILED };
  }
  if (!pending) return { ok: false, message: dbRefusal({ message: "SIGNATURE_NOT_PENDING" }) };
  const bytes = byteaToBytes(pending.png);
  if (pending.sha256 !== parsed.data.sha256) return { ok: false, message: dbRefusal({ message: "SIGNATURE_PENDING_CHANGED" }) };
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== pending.sha256 || !inspectSignaturePng(bytes).ok) {
    log.error({ event: "signature.activate_pending_invalid" });
    return { ok: false, message: FAILED };
  }

  // Write-once upload by the doctor's own session; a version taken by a parallel attempt moves on to the next one (twice at most).
  let path: string | null = null;
  for (let attempt = 0; attempt < 2 && !path; attempt++) {
    const version = await nextVersion(ctx);
    if (!version) break;
    const candidate = `${ctx.tenantId}/${ctx.userId}/sig_v${version}.png`;
    const { error } = await ctx.db.storage.from(SIGNATURE_BUCKET).upload(candidate, bytes, { contentType: "image/png", upsert: false });
    if (!error) path = candidate;
    else log.warn({ event: "signature.activate_upload_failed", code: errorTag(error) });
  }
  if (!path) return { ok: false, message: FAILED };

  const { data, error } = await ctx.db.rpc("activate_doctor_signature", { p_storage_path: path, p_sha256: pending.sha256 });
  if (error) {
    if (error.message === "RECENT_AUTH_REQUIRED") {
      return { ok: false, message: await recentAuthRefusalAfterDb("signature.activate"), code: "recent_auth_required" };
    }
    if (!["SIGNATURE_NOT_PENDING", "SIGNATURE_PENDING_CHANGED", "SIGNATURE_DOCTOR_ONLY"].includes(error.message)) {
      log.error({ event: "signature.activate_failed", code: errorTag(error) });
    }
    return { ok: false, message: dbRefusal(error) };
  }
  revalidatePath("/profile");
  return { ok: true, version: Number((data as { version?: unknown } | null)?.version ?? 0) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Remove, discard, print setting
// ---------------------------------------------------------------------------------------------------------------------------------

export type RemoveSignatureResult = { ok: true; removed: boolean } | SignatureFailure;

export async function removeSignatureAction(): Promise<RemoveSignatureResult> {
  await markAction("signature.remove");
  const guard = await doctorContext();
  if (!guard.ok) return guard;
  const { data, error } = await guard.ctx.db.rpc("remove_doctor_signature");
  if (error) {
    if (error.message !== "SIGNATURE_DOCTOR_ONLY") log.error({ event: "signature.remove_failed", code: errorTag(error) });
    return { ok: false, message: error.message === "SIGNATURE_DOCTOR_ONLY" ? DOCTOR_ONLY : "Could not remove the signature. Try again." };
  }
  revalidatePath("/profile");
  return { ok: true, removed: (data as { removed?: unknown } | null)?.removed === true };
}

export type DiscardPendingResult = { ok: true } | SignatureFailure;

export async function discardPendingSignatureAction(): Promise<DiscardPendingResult> {
  const guard = await doctorContext();
  if (!guard.ok) return guard;
  const { ctx } = guard;
  const { error } = await ctx.db.from("doctor_signature_pending").delete().eq("tenant_id", ctx.tenantId).eq("user_id", ctx.userId);
  if (error) {
    log.warn({ event: "signature.discard_failed", code: errorTag(error) });
    return { ok: false, message: FAILED };
  }
  return { ok: true };
}

const printSchema = z.object({ enabled: z.boolean() }).strict();

export type PrintSignatureResult = { ok: true; enabled: boolean } | SignatureFailure;

export async function setPrintSignatureAction(input: unknown): Promise<PrintSignatureResult> {
  await markAction("signature.set_print");
  const guard = await doctorContext();
  if (!guard.ok) return guard;
  const parsed = printSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: FAILED };
  const { error } = await guard.ctx.db.rpc("set_doctor_signature_print", { p_enabled: parsed.data.enabled });
  if (error) {
    if (error.message !== "SIGNATURE_DOCTOR_ONLY") log.error({ event: "signature.set_print_failed", code: errorTag(error) });
    return { ok: false, message: error.message === "SIGNATURE_DOCTOR_ONLY" ? DOCTOR_ONLY : "Could not save the setting. Try again." };
  }
  revalidatePath("/profile");
  return { ok: true, enabled: parsed.data.enabled };
}
