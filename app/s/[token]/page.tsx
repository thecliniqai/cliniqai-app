import type { Metadata } from "next";
import { PublicPage, PublicStateCard } from "@/components/public/public-page";
import { PhoneSignatureCapture } from "@/components/signatures/phone-signature-capture";
import { isCaptureToken, signatureCaptureInfo } from "@/features/signatures/public";

/**
 * `/s/<token>`: CLQ-32 "Sign on my phone". The doctor scans the QR code on the desktop; this page needs no login (the one-time token
 * is the authorisation) and shows only "Signature for Dr. <first name>", the signature pad and Upload. Nothing else: no clinic, no
 * patient, no ids. The upload lands in the doctor's pending slot; the doctor confirms it on the desktop with their password. Dynamic
 * (no-store), `no-referrer` (lib/security/headers.ts) and rate-limited per address in the proxy like the other token pages.
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Signature", robots: { index: false, follow: false } };

export default async function SignatureCapturePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const info = isCaptureToken(token) ? await signatureCaptureInfo(token) : ({ status: "not_found" } as const);

  if (info.status === "ok") return <PhoneSignatureCapture token={token} firstName={info.firstName} />;

  return (
    <PublicPage>
      {info.status === "used" ? (
        <PublicStateCard state="used" tone="warning" title="This link was already used">
          Your signature was already sent from this link. To send a new one, choose &ldquo;Sign on my phone&rdquo; again on the computer.
        </PublicStateCard>
      ) : info.status === "exhausted" ? (
        <PublicStateCard state="exhausted" tone="warning" title="Too many tries with this link">
          This link allows 3 tries. Choose &ldquo;Sign on my phone&rdquo; again on the computer for a new QR code.
        </PublicStateCard>
      ) : info.status === "expired" ? (
        <PublicStateCard state="expired" tone="warning" title="This link has expired">
          Signature links work for 10 minutes. Choose &ldquo;Sign on my phone&rdquo; again on the computer for a new QR code.
        </PublicStateCard>
      ) : (
        <PublicStateCard state="invalid" tone="danger" title="This link is not valid">
          Scan the QR code on the computer again, or ask for a new one.
        </PublicStateCard>
      )}
    </PublicPage>
  );
}
