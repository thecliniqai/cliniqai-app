import { NextRequest, NextResponse } from "next/server";
import { limitPublicTokenRequest } from "@/lib/rate-limit/public";
import { isCaptureToken, submitSignatureCapture } from "@/features/signatures/public";
import { signaturePngMessage, SIGNATURE_MAX_BYTES } from "@/features/signatures/png";
import { verifySignaturePng } from "@/features/signatures/png-server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * CLQ-32 "Sign on my phone": the phone page's upload, `POST /api/s/<token>` with the PNG bytes as the body. No session by design: the
 * one-time capture token is the authorisation (`submit_signature_capture`, migration 000212, through the anon client). The bytes are
 * checked here (PNG signature, IHDR <= 600 x 200, IEND, <= 150 KB; the declared content type is ignored) and again in the database.
 * The image only lands in the doctor's pending slot: it becomes their signature after they confirm on the desktop with their password.
 * Answers carry no ids: 200 ok, 400 malformed token or unusable image, 404 no such link, 410 used or expired, 413 too large, 429
 * rate-limited (30 a minute per address, the public token bucket).
 */

const NO_STORE = { "Cache-Control": "private, no-store" } as const;
const NOT_FOUND = "This signature link is not valid. Ask for a new QR code on the computer.";
const USED = "This signature link was already used. Ask for a new QR code on the computer.";
const EXPIRED = "This signature link has expired. Ask for a new QR code on the computer.";
const EXHAUSTED = "Too many tries with this signature link. Ask for a new QR code on the computer.";
const BUSY = "Too many unconfirmed signatures. Confirm or discard one on the computer, or try again tomorrow.";

/** The request body, or null once it passes `limit` bytes (the rest is not read). */
async function readCapped(request: NextRequest, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function POST(request: NextRequest, context: { params: Promise<{ token: string }> }) {
  const limited = await limitPublicTokenRequest(request);
  if (limited) return limited;
  try {
    const { token } = await context.params;
    if (!isCaptureToken(token)) return NextResponse.json({ error: NOT_FOUND }, { status: 400, headers: NO_STORE });

    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > SIGNATURE_MAX_BYTES) {
      return NextResponse.json({ error: signaturePngMessage("size") }, { status: 413, headers: NO_STORE });
    }
    const bytes = await readCapped(request, SIGNATURE_MAX_BYTES);
    if (!bytes) return NextResponse.json({ error: signaturePngMessage("size") }, { status: 413, headers: NO_STORE });

    const check = verifySignaturePng(bytes);
    const status = await submitSignatureCapture(token, check.ok ? bytes : null);
    switch (status) {
      case "ok":
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      case "invalid":
        return NextResponse.json({ error: signaturePngMessage(check.ok ? "not_png" : check.reason) }, { status: 400, headers: NO_STORE });
      case "used":
        return NextResponse.json({ error: USED, state: "used" }, { status: 410, headers: NO_STORE });
      case "expired":
        return NextResponse.json({ error: EXPIRED, state: "expired" }, { status: 410, headers: NO_STORE });
      case "exhausted":
        return NextResponse.json({ error: EXHAUSTED, state: "exhausted" }, { status: 410, headers: NO_STORE });
      case "busy":
        return NextResponse.json({ error: BUSY }, { status: 429, headers: NO_STORE });
      default:
        return NextResponse.json({ error: NOT_FOUND }, { status: 404, headers: NO_STORE });
    }
  } catch (err: unknown) {
    log.error({ event: "signature.capture_route.failed", code: errorTag(err), requestId: await getRequestId() });
    return NextResponse.json({ error: "Could not upload the signature. Try again." }, { status: 500, headers: NO_STORE });
  }
}
