import React from "react";
import { pdf } from "@react-pdf/renderer";
import { PrescriptionDocument, type CompactBreak, type PrescriptionDocumentOptions, type SideKey } from "./prescription-document";
import type { PrescriptionPdfPayload } from "./types";

/**
 * Rendering a prescription to bytes (CLQ-33). Pure: nothing is stored or fetched.
 *
 * Design C (A4) and page breaks: react-pdf can flow a two-column row onto later pages, but a long Rx then leaves one column running on alone (a page of
 * sidebar with no medicines beside it) and splits the reading order across pages. The PO's fallback is used instead whenever the Rx runs past page 1: a
 * layout pass renders the two columns once and records the page each medicine row and each sidebar section ends on; the real render keeps in the columns
 * only what ended on page 1, and the rest continues full width (medicines first, then the remaining notes, then the follow-up and the signature). A Rx that
 * fits on one page is rendered as two columns. Both passes are deterministic, so a signed version still renders to the same bytes every time.
 */

async function toBuffer(payload: PrescriptionPdfPayload, options: PrescriptionDocumentOptions): Promise<Buffer> {
  const doc = React.createElement(PrescriptionDocument, {
    payload,
    options,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- react-pdf's pdf() types want a Document element
  }) as any;
  const out = await pdf(doc).toBuffer();
  if (Buffer.isBuffer(out)) return out;
  const chunks: Buffer[] = [];
  for await (const chunk of out as unknown as AsyncIterable<Uint8Array | string>) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** The page break of a Design C prescription: `columns` when everything (the follow-up and the signature included) ends on page 1, else the split at page 1. */
export async function compactBreakOf(payload: PrescriptionPdfPayload): Promise<CompactBreak> {
  const pages = new Map<string, number>();
  await toBuffer(payload, {
    compactBreak: { mode: "columns" },
    probe: (key, page) => pages.set(key, page),
  });
  const all = [...pages.values()];
  if (all.length === 0 || all.every((p) => p === 1)) return { mode: "columns" };
  let splitAt = 0;
  while (pages.get(`med:${splitAt + 1}`) === 1) splitAt += 1;
  const side: SideKey[] = [];
  for (const key of ["vitals", "complaints", "exam", "diagnosis", "investigations", "advice"] as SideKey[]) {
    // A section is kept only with every section before it: the sidebar never skips one and shows a later one.
    const page = pages.get(`side:${key}`);
    if (page !== 1) break;
    side.push(key);
  }
  return { mode: "split", splitAt, side };
}

/** The PDF bytes of a prescription (A4: Design C with its page break chosen; A5: Design A). */
export async function renderRxPdfBytes(payload: PrescriptionPdfPayload): Promise<Buffer> {
  const compact = payload.paper_size !== "A5";
  const compactBreak = compact ? await compactBreakOf(payload) : undefined;
  return toBuffer(payload, { compactBreak });
}
