import crypto from "crypto";

export interface WebhookSignatureResult {
  header: string;
  signature: string;
  timestamp: number;
}

/**
 * Computes an HMAC-SHA256 signature over `${timestamp}.${payloadString}`
 * using the subscription's signing secret, matching the Stripe webhook standard.
 *
 * Header format: `X-ClinicQ-Signature: t={timestamp},v1={hex_signature}`. V2-12A 12A-05 (D-16): for 24 h after a secret
 * rotation the header carries a second `v1=` signature made with the previous secret, so a receiver that still holds the
 * old secret keeps verifying while it switches (`t=...,v1=<new>,v1=<old>`, the Stripe form).
 */
export function generateWebhookSignature(
  payloadString: string,
  secret: string,
  timestamp?: number,
  previousSecret?: string | null
): WebhookSignatureResult {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const signedPayload = `${t}.${payloadString}`;
  const sign = (key: string) => crypto.createHmac("sha256", key).update(signedPayload).digest("hex");
  const signature = sign(secret);
  const header = previousSecret ? `t=${t},v1=${signature},v1=${sign(previousSecret)}` : `t=${t},v1=${signature}`;

  return {
    header,
    signature,
    timestamp: t,
  };
}

/**
 * Verifies that a webhook request's `X-ClinicQ-Signature` matches the computed signature
 * using constant-time comparison, and that the signature timestamp is within the tolerance window.
 *
 * @param payloadString The exact raw string body of the request.
 * @param header The `X-ClinicQ-Signature` header value (`t=...,v1=...`).
 * @param secret The webhook subscription's signing secret.
 * @param toleranceSeconds Maximum acceptable clock skew/age (default: 300 seconds).
 */
export function verifyWebhookSignature(
  payloadString: string,
  header: string,
  secret: string,
  toleranceSeconds: number = 300
): { valid: boolean; error?: string } {
  if (!header || typeof header !== "string") {
    return { valid: false, error: "Missing or invalid signature header." };
  }

  // Parse `t={timestamp},v1={hex_signature}`
  // Several `v1=` signatures may be present (a rotation's 24 h window, D-16): any one that matches verifies.
  const items = header.split(",");
  let timestampStr: string | undefined;
  const signatures: string[] = [];

  for (const item of items) {
    const [k, ...vParts] = item.trim().split("=");
    const v = vParts.join("=");
    if (k === "t") timestampStr = v;
    if (k === "v1") signatures.push(v);
  }

  if (!timestampStr || signatures.length === 0) {
    return { valid: false, error: "Malformed signature header format: expected 't={timestamp},v1={signature}'." };
  }

  const timestamp = parseInt(timestampStr, 10);
  if (isNaN(timestamp)) {
    return { valid: false, error: "Invalid timestamp in signature header." };
  }

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > toleranceSeconds) {
    return { valid: false, error: "Webhook signature timestamp is outside the allowable tolerance window." };
  }

  const expectedSignedPayload = `${timestamp}.${payloadString}`;
  const expectedSignature = crypto
    .createHmac("sha256", secret)
    .update(expectedSignedPayload)
    .digest("hex");

  const expectedBuffer = Buffer.from(expectedSignature, "hex");
  for (const signature of signatures) {
    // 12A-06a L8: a malformed value does not end the search; every v1 value is tried.
    if (!/^[0-9a-f]+$/i.test(signature)) continue;
    const sigBuffer = Buffer.from(signature, "hex");
    if (sigBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(sigBuffer, expectedBuffer)) {
      return { valid: true };
    }
  }
  return { valid: false, error: "Signature mismatch." };
}
