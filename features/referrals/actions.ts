"use server";

import { revalidatePath } from "next/cache";
import { requireServiceContext, resolveServiceContext } from "@/lib/auth/context";
import { Referral } from "@/lib/db/types";
import * as referralsService from "./service";
import { CreateReferralInput, CloseReferralLoopInput } from "./types";
import { markAction } from "@/lib/observability/db-timing";

// Each action authenticates and checks permission before it reads any input and derives the tenant and actor from
// the session (ADR-0005 D1), then delegates to the server-only service. Actions that threw on an authentication or
// permission failure still throw; the others return their existing failure shape.
// V2-05 05-02b: referrals are clinical (target matrix: consultations:view / consultations:edit, both clinics); the
// writes and the letter reads use those keys. The register is a server page since V2-11 11-01 (`public.referrals_page`,
// consultations:view); the list actions it called are gone.

function revalidate(path: string) {
  try {
    revalidatePath(path);
  } catch {
    // Outside a Next.js request (tests) revalidation is a no-op
  }
}

/**
 * Creates a clinical referral (out-of-network specialist or in-network partner clinic).
 */
export async function createReferral(
  input: CreateReferralInput
): Promise<{ success: boolean; referral?: Referral; signedUrl?: string; error?: string }> {
  await markAction("referrals.create_referral");
  const ctx = await requireServiceContext("consultations:edit");
  // V2-11 11-07 (review I M-1): no revalidation. A revalidatePath in an action re-renders the CALLER's page (the record or the
  // consult), which wrote a second patient.view row and paid a full RSC refresh; neither shows the referral, and the register is
  // a dynamic server page read on every visit.
  return referralsService.createReferral(ctx, input);
}

/**
 * V2-11 11-01 (R-35): lists or unlists the active clinic in the referral directory (in-network referrals may be sent to a listed clinic). A clinic
 * settings write: clinic:manage, the sensitive checks of `clinic_settings.referral_directory`.
 */
export async function setReferralDirectoryListing(listed: boolean): Promise<{ success: boolean; listed?: boolean; error?: string }> {
  await markAction("referrals.set_referral_directory_listing");
  const resolved = await resolveServiceContext("clinic:manage", "full", { sensitive: "clinic_settings.referral_directory" });
  if (!resolved.ok) return { success: false, error: resolved.error };
  return referralsService.setReferralDirectoryListing(resolved.ctx, listed);
}

/**
 * Marks an inbound referral as acknowledged by the receiving clinic.
 */
export async function acknowledgeReferral(referralId: string): Promise<{ success: boolean; error?: string }> {
  await markAction("referrals.acknowledge_referral");
  const ctx = await requireServiceContext("consultations:edit");
  const result = await referralsService.acknowledgeReferral(ctx, referralId);
  if (result.success) revalidate("/referrals");
  return result;
}

/**
 * Closes the referral loop with the receiving clinic's notes.
 */
export async function closeReferralLoop(input: CloseReferralLoopInput): Promise<{ success: boolean; error?: string }> {
  await markAction("referrals.close_referral_loop");
  const ctx = await requireServiceContext("consultations:edit");
  const result = await referralsService.closeReferralLoop(ctx, input);
  // Closed from the register (its own router.refresh); the record shows no referral (11-07, I M-1: no record re-render).
  if (result.success) revalidate("/referrals");
  return result;
}

/**
 * Returns a short-lived (5-minute, `VIEW_LINK_TTL_SECONDS`) signed URL for the referral letter PDF.
 */
export async function getReferralSignedUrl(
  referralId: string
): Promise<{ success: boolean; signedUrl?: string; error?: string }> {
  await markAction("referrals.get_referral_signed_url");
  const ctx = await requireServiceContext("consultations:view");
  return referralsService.getReferralSignedUrl(ctx, referralId);
}

/**
 * Referrals for one patient of the active clinic.
 */
export async function getPatientReferrals(
  patientId: string
): Promise<{ success: boolean; referrals: Referral[]; error?: string }> {
  await markAction("referrals.get_patient_referrals");
  const ctx = await requireServiceContext("patients:view");
  return referralsService.getPatientReferrals(ctx, patientId);
}

/**
 * Shares a referral letter via WhatsApp with a secure tokenized link.
 */
export async function shareReferralLetterViaWhatsApp(
  referralId: string
): Promise<{ success: boolean; shareUrl?: string; token?: string; error?: string }> {
  await markAction("referrals.share_referral_letter_via_whats_app");
  const resolved = await resolveServiceContext("consultations:view");
  if (!resolved.ok) return { success: false, error: resolved.error };
  return referralsService.shareReferralLetterViaWhatsApp(resolved.ctx, referralId);
}
