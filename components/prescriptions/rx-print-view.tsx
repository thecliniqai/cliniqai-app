"use client";

import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { buildRxContent, type RxContent, type RxContentMedication } from "@/features/prescriptions/pdf/content";
import { dosePatternText, isZeroDose } from "@/features/prescriptions/pdf/dose";
import { effectiveMargins, PAPER } from "@/features/prescriptions/pdf/layout";
import type { PrescriptionPdfPayload } from "@/features/prescriptions/pdf/types";
import "./rx-print.css";

/**
 * The prescription's print view (V2-09c 09C-04, R-12; DESIGN_SYSTEM §7.10; CTO ruling Q-2; CLQ-33 redesign): the signed Rx as the browser prints it. It reads
 * the same words as the PDF (`buildRxContent`, output `print`) and the same paper and margins (`layout.ts`), so "Print Rx" on a screen and the PDF for WhatsApp
 * agree. The layout follows the PDF's: A4 is Design C (the clinical notes in a side column next to the medicines), A5 is Design A (one column). It is not on
 * screen: `RxPrintPortal` mounts it at the end of `<body>`, `rx-print.css` hides it until the browser prints and hides everything else then, and the `@page`
 * rule it writes sets the paper (A4 or A5) and the margins (the design margins on blank paper; the clinic's stationery margins on pre-printed paper, so
 * nothing prints over the letterhead).
 *
 * The signature: a blank space for the pen over "Doctor's signature" (D2), or the doctor's own image there when they turned on "Print my signature too" and
 * the version was signed with it; "DRAFT, not signed" for a draft. The last medicine, the follow-up and the signature are one unbreakable block (Fix 1).
 *
 * The page numbers ("Rx v1 · Page 1 of 2") are drawn by the browser in the bottom margin box on blank paper only: on pre-printed paper that box would sit over
 * the clinic's stationery, so the footer there is the version alone, inside the content area.
 */
const H = "mb-1 border-b border-border pb-0.5 font-semibold tracking-wide text-info-fg uppercase";

function PrintList({ title, items }: { title: string; items: React.ReactNode[] }) {
  if (items.length === 0) return null;
  return (
    <section data-rx-print-keep="" className="mb-2">
      <h2 className={H} style={{ fontSize: "8pt" }}>
        {title}
      </h2>
      <ul>
        {items.map((item, i) => (
          <li key={i}>• {item}</li>
        ))}
      </ul>
    </section>
  );
}

function PrintDose({ m }: { m: RxContentMedication }) {
  if (!m.dose) return <strong>{m.dosage}</strong>;
  return (
    <span className="inline-flex gap-1.5" aria-label={dosePatternText(m.dose)}>
      {m.dose.values.map((v, i) => (
        <span key={i} className="inline-flex flex-col items-center">
          <strong className={isZeroDose(v) ? "font-normal text-fg-muted" : ""} style={{ fontSize: "11pt", lineHeight: 1.1 }}>
            {v}
          </strong>
          <span className="text-fg-muted" style={{ fontSize: "7pt" }}>
            {m.dose!.labels[i]}
          </span>
        </span>
      ))}
      {m.dose.unit && <span className="self-start text-fg-muted">{m.dose.unit}</span>}
    </span>
  );
}

function PrintMedRow({ m }: { m: RxContentMedication }) {
  return (
    <div className="flex gap-2 border-b border-border py-1" style={{ breakInside: "avoid" }}>
      <span className="w-4 text-fg-muted">{m.n}.</span>
      <div className="min-w-0 flex-1">
        <strong>{m.name}</strong>
        {m.generic && <span className="block text-fg-muted">{m.generic}</span>}
        {m.note && <span className="block">{m.note}</span>}
      </div>
      <div style={{ width: "88pt" }}>
        <PrintDose m={m} />
      </div>
      <div className="text-right" style={{ width: "64pt" }}>
        <strong className="block">{m.duration}</strong>
        {m.timing && <span className="block text-fg-muted">{m.timing}</span>}
      </div>
    </div>
  );
}

function PrintSignature({ content }: { content: RxContent }) {
  const sig = content.signature;
  if (sig.kind === "draft") {
    return (
      <div className="border border-dashed border-warning-fg p-2 text-center" style={{ width: "190pt" }}>
        <p className="font-semibold text-warning-fg">{sig.label}</p>
        <p>{sig.doctor}</p>
      </div>
    );
  }
  return (
    <div className="text-center" style={{ width: "180pt" }} data-rx-print-signature={sig.kind}>
      <div className="flex items-end justify-center" style={{ height: "46pt" }}>
        {sig.kind === "pen-image" && sig.image ? (
          // eslint-disable-next-line @next/next/no-img-element -- a checked data: URI in a print-only view (no optimisation, no fetch)
          <img src={sig.image.src} alt="" style={{ maxWidth: "150pt", maxHeight: "44pt", objectFit: "contain" }} />
        ) : null}
      </div>
      <p className="border-t border-border-strong pt-0.5 text-fg-muted">{sig.label}</p>
      <p className="font-semibold">{sig.doctor}</p>
      {sig.reg && <p className="text-fg-muted">{sig.reg}</p>}
    </div>
  );
}

function PrintEnd({ content, last }: { content: RxContent; last: React.ReactNode }) {
  return (
    <div data-rx-print-keep="" data-rx-print-end="">
      {last}
      <div className="mt-2 flex items-end justify-between gap-3">
        {content.followUp ? (
          <p className="rounded border border-info-fg px-2 py-1">
            <span className="mr-2 font-semibold tracking-wide text-info-fg uppercase" style={{ fontSize: "8pt" }}>
              {content.headings.followUp}
            </span>
            <strong>{content.followUp}</strong>
          </p>
        ) : (
          <span />
        )}
        <PrintSignature content={content} />
      </div>
    </div>
  );
}

function examItems(content: RxContent): string[] {
  const exam = content.exam;
  if (!exam) return [];
  return [exam.general ? `${content.headings.generalSigns}${exam.general}` : null, ...exam.abnormal, exam.normal ? `${content.headings.normal}${exam.normal}` : null].filter(
    (x): x is string => Boolean(x)
  );
}

export function RxPrintView({ content }: { content: RxContent }) {
  const h = content.headings;
  const compact = content.design === "compact";
  const meds = content.medications;
  const lastMed = meds.length > 0 ? <PrintMedRow m={meds[meds.length - 1]} /> : null;
  const medsHead = (
    <h2 className="mb-1 flex items-center gap-1.5 font-semibold tracking-wide text-info-fg uppercase" style={{ fontSize: "8pt" }}>
      <span className="font-normal" style={{ fontSize: "16pt", lineHeight: 1 }} aria-hidden="true">
        ℞
      </span>
      {h.medicines}
    </h2>
  );
  const diagnoses = content.diagnoses.map((d) => (d.code ? `${d.name} (${d.code})` : d.name));
  const vitals = content.vitals.map((v) => `${v.label} ${v.value}`);
  // A5: the investigations and the advice come last when there are any; they then travel with the signature, else the last medicine does.
  const notesLast = content.investigations.length > 0 || content.advice.length > 0;
  return (
    <article data-rx-print="" data-rx-design={content.design} aria-hidden="true" className="bg-surface text-fg" style={{ fontSize: "9pt", lineHeight: 1.3 }}>
      {content.regenerated && <p className="mb-2 border border-warning-fg p-1.5 font-semibold text-warning-fg">{content.regenerated}</p>}
      {content.amendment && (
        <div className="mb-2 border border-warning-fg bg-warning-bg p-1.5">
          <p className="font-semibold text-warning-fg">{content.amendment.title}</p>
          {content.amendment.reason && <p className="text-warning-fg">{content.amendment.reason}</p>}
        </div>
      )}
      {content.letterhead && (
        <header className="mb-1.5 flex items-start justify-between gap-3 border-b-2 border-info-fg pb-1.5">
          <div className="flex min-w-0 items-start gap-2.5">
            {content.letterhead.logo && (
              // The logo's box is fixed (A4 120 × 40 pt, A5 99 × 32.4 pt): the aspect is kept and it never grows the header.
              // eslint-disable-next-line @next/next/no-img-element -- a checked data: URI in a print-only view (no optimisation, no fetch)
              <img
                src={content.letterhead.logo.src}
                alt=""
                data-rx-print-logo=""
                style={{ maxWidth: compact ? "120pt" : "99pt", maxHeight: compact ? "40pt" : "32.4pt", objectFit: "contain" }}
              />
            )}
            <div className="min-w-0">
              <h1 className="font-bold" style={{ fontSize: compact ? "15pt" : "12.6pt", lineHeight: 1.15 }}>
                {content.letterhead.clinicName}
              </h1>
              {[content.letterhead.address, content.letterhead.contact, content.letterhead.statutory].filter(Boolean).map((line) => (
                <p key={line} className="text-fg-muted">
                  {line}
                </p>
              ))}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <p className="font-bold text-info-fg" style={{ fontSize: "11pt" }}>
              {content.letterhead.doctorName}
            </p>
            {content.letterhead.doctorQualifications && <p className="text-fg-muted">{content.letterhead.doctorQualifications}</p>}
            {content.letterhead.doctorReg && <p className="text-fg-muted">{content.letterhead.doctorReg}</p>}
          </div>
        </header>
      )}
      <section data-rx-print-keep="" className="mb-2 flex justify-between gap-2 border-b border-border pb-1">
        <div>
          <p className="font-bold" style={{ fontSize: "11pt" }}>
            {content.patient.name}
          </p>
          <p className="text-fg-muted">{[content.patient.ageSex, content.patient.uhid, content.patient.abha, content.patient.phone].filter(Boolean).join(" · ")}</p>
        </div>
        <div className="text-right">
          <p className="font-bold">{content.patient.date}</p>
          <p className="text-fg-muted">{content.patient.visitId}</p>
        </div>
      </section>
      {compact ? (
        <div className="flex gap-3">
          <aside className="shrink-0 border-r border-border pr-2" style={{ width: "31%" }}>
            <PrintList title={h.vitals} items={vitals} />
            <PrintList title={h.complaints} items={content.complaints} />
            <PrintList title={h.examination} items={examItems(content)} />
            <PrintList title={h.diagnosis} items={diagnoses} />
            <PrintList title={h.investigations} items={content.investigations} />
            <PrintList title={h.advice} items={content.advice} />
          </aside>
          <div className="min-w-0 flex-1">
            {medsHead}
            {meds.slice(0, -1).map((m) => (
              <PrintMedRow key={m.n} m={m} />
            ))}
            <PrintEnd content={content} last={lastMed} />
          </div>
        </div>
      ) : (
        <>
          {vitals.length > 0 && <p className="mb-2 border-b border-border pb-1">{vitals.join(" · ")}</p>}
          <div className="grid grid-cols-2 gap-4">
            <PrintList title={h.complaints} items={content.complaints} />
            <PrintList title={h.examination} items={examItems(content)} />
          </div>
          <PrintList title={h.diagnosis} items={diagnoses} />
          {medsHead}
          {(notesLast ? meds : meds.slice(0, -1)).map((m) => (
            <PrintMedRow key={m.n} m={m} />
          ))}
          <PrintEnd
            content={content}
            last={
              notesLast ? (
                <div className="mt-2 grid grid-cols-2 gap-4">
                  <PrintList title={h.investigations} items={content.investigations} />
                  <PrintList title={h.advice} items={content.advice} />
                </div>
              ) : (
                lastMed
              )
            }
          />
        </>
      )}
      <footer className="mt-4 flex justify-between border-t border-border pt-1 text-fg-muted" style={{ fontSize: "7pt" }}>
        <span>{content.footerLeft}</span>
        <span>{content.preprinted ? `Rx v${content.version}` : ""}</span>
      </footer>
    </article>
  );
}

/** The `@page` rule of a prescription: its paper and its margins (CSS points). Exported for the tests. */
export function rxPageRule(payload: Pick<PrescriptionPdfPayload, "paper_size" | "letterhead_mode" | "letterhead_margins">, version: number): string {
  const paper = payload.paper_size === "A5" ? "A5" : "A4";
  const { scale } = PAPER[paper];
  const side = Math.round(36 * scale * 100) / 100;
  const preprinted = payload.letterhead_mode === "preprinted_letterhead";
  const { top, bottom } = preprinted ? effectiveMargins(payload) : { top: Math.round(36 * scale * 100) / 100, bottom: Math.round(40 * scale * 100) / 100 };
  // The page line is the browser's, in the bottom margin box, on blank paper only (that box would print over pre-printed stationery).
  const pageLine = preprinted ? "" : ` @bottom-right { content: "Rx v${version} · Page " counter(page) " of " counter(pages); font-size: 7pt; }`;
  return `@page { size: ${paper} portrait; margin: ${top}pt ${side}pt ${bottom}pt ${side}pt;${pageLine} }`;
}

const subscribe = () => () => undefined;

/**
 * Mounts the print view at the end of `<body>` (a sibling of the app, so `rx-print.css` can hide the app and show this) together with the `@page` rule of
 * this prescription. Renders nothing on the server and until the page has hydrated. The view is hidden from assistive technology: it is a print copy of what
 * the page already says.
 */
export function RxPrintPortal({ payload }: { payload: PrescriptionPdfPayload }) {
  const mounted = useSyncExternalStore(subscribe, () => true, () => false);
  if (!mounted) return null;
  const content = buildRxContent(payload, { output: "print" });
  return createPortal(
    <div data-rx-print-root="" data-paper={content.paper} data-letterhead={payload.letterhead_mode}>
      <style>{rxPageRule(payload, content.version)}</style>
      <RxPrintView content={content} />
    </div>,
    document.body,
  );
}
