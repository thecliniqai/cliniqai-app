import "server-only";

import { resolveServiceContext } from "@/lib/auth/context";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { loadPrescriptionPdfSource } from "./payload";
import type { PrescriptionPdfPayload } from "./types";

/**
 * The signed prescription as the browser prints it (V2-09c 09C-04, R-12; CTO ruling Q-2): the PDF's own payload, only for a sealed record and a role that
 * may read prescriptions. A separate read the page does not wait for (V2-09e R-9): the workspace draws the print view when it resolves. A failed or refused
 * read, or one that is not complete, is "no print view": "Print Rx" is then the PDF link, which serves the verified archive or says "try again". A logo or
 * signature image that could not be downloaded does not stop the print: no logo, and the blank space for the pen signature.
 */
export async function readPrintPayload(visitId: string): Promise<PrescriptionPdfPayload | null> {
  try {
    const resolved = await resolveServiceContext("prescriptions:view");
    if (!resolved.ok) return null;
    const source = await loadPrescriptionPdfSource(resolved.ctx, visitId, { output: "print" });
    if (source && !source.complete) {
      log.warn({ event: "consultation.print_payload.incomplete", requestId: await getRequestId() });
      return null;
    }
    // Review HIGH-1: only a sealed record has a print view (an open amendment is not signed).
    return source?.header?.signed_at && source.payload.signature_state === "signed" && source.payload.medications.length > 0 ? source.payload : null;
  } catch (err) {
    log.error({ event: "consultation.print_payload.failed", code: errorTag(err), requestId: await getRequestId() });
    return null;
  }
}
