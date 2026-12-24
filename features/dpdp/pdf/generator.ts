import React from "react";
import { pdf } from "@react-pdf/renderer";
import { MedicalSummaryDocument } from "./medical-summary-doc";
import type { DpdpExportBundle } from "../export";
import { DEFAULT_CLINIC_TZ } from "@/lib/datetime";

/**
 * Converts a Node ReadableStream or raw buffer into a single Buffer.
 */
async function streamToBuffer(stream: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(stream)) {
    return stream;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (stream && typeof (stream as any)[Symbol.asyncIterator] === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of stream as AsyncIterable<Uint8Array | Buffer | string>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return Buffer.from(stream as any);
}

/**
 * Compiles a comprehensive clinic-branded Medical Summary PDF server-side
 * using @react-pdf/renderer under the DPDP Act 2023 Right to Access.
 * Returns binary Node Buffer without writing to disk.
 */
export async function generateDpdpMedicalSummaryPdf(
  bundle: DpdpExportBundle,
  /** CLQ-40: the clinic's zone for every date and time printed (the server runs in UTC). */
  timeZone: string = DEFAULT_CLINIC_TZ
): Promise<Buffer> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = React.createElement(MedicalSummaryDocument, { payload: bundle, timeZone }) as any;
  const instance = pdf(doc);
  const stream = await instance.toBuffer();
  return streamToBuffer(stream);
}
