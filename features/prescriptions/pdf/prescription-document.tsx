import React from "react";
import { Circle, Document, Image, Page, Path, Rect, StyleSheet, Svg, Text, View } from "@react-pdf/renderer";
import { PDF_RX_SANS, registerRxPdfFonts } from "@/lib/pdf/fonts";
import { buildRxContent, type RxContent, type RxContentMedication } from "./content";
import { isZeroDose } from "./dose";
import { effectiveMargins, PAPER } from "./layout";
import { fitLogo } from "./logo";
import type { PrescriptionPdfPayload } from "./types";

export type { PrescriptionPdfPayload } from "./types";

/**
 * The prescription as a PDF (V2-09a 09A-03; V2-09c 09C-04, R-12; CLQ-33 redesign). The words come from `buildRxContent` (shared with the print view); this
 * file is the layout. PO decision D7 (2026-12-20): A4 is Design C (two-column compact: the clinical notes in a sidebar, the medicines in the main column),
 * A5 is Design A (clean clinical, one column).
 *
 * - Paper: A4 or A5 from the version's own `paper_size`; every A5 length is scaled 0.9 and no A5 text is below 8pt.
 * - Letterhead: on blank paper the clinic and doctor block is printed at the top; on pre-printed stationery it is not, and NOTHING is printed inside the
 *   clinic's own top and bottom margins (`letterhead_margins`, points; defaults 110 and 60).
 * - Colours: one brand blue on rules and headings, dark ink for text; everything stays legible on a black-and-white printer.
 * - Font: Noto Sans (embedded, D8), with ℞. Determinism: the document's creation and modification date are the version's signature, the logo is a checked
 *   data URI (no fetch at render time), so a signed version renders to the same bytes every time.
 * - Page breaks: a medicine row, the follow-up box and the signature are never split (`wrap={false}`); a heading keeps its first line (`minPresenceAhead`).
 */

const C = {
  brand: "#246bce",
  brandDark: "#1d58ab",
  ink: "#151c2c",
  ink2: "#465268",
  muted: "#5c6981",
  zero: "#8a94a8",
  rule: "#cdd5e1",
  rule2: "#e4e9f1",
  tint: "#eef5fd",
  soft: "#f4f6fa",
  warnBorder: "#b45309",
  warnText: "#92400e",
  warnFill: "#fef3c7",
} as const;

type U = (n: number) => number;

/** No automatic hyphens: a clinic's or a medicine's name is never cut as "Clin-ic" (a word longer than its line still breaks). */
const noHyphen = (word: string) => [word];

/** react-pdf's Text without hyphenation (the prop is per Text; the global callback would change the receipt too). */
function T(props: React.ComponentProps<typeof Text>) {
  return <Text hyphenationCallback={noHyphen} {...props} />;
}

function scaler(scale: number): U {
  return (n) => Math.round(n * scale * 100) / 100;
}

function makeStyles(u: U) {
  return StyleSheet.create({
    h: {
      fontSize: u(9),
      fontWeight: 700,
      letterSpacing: u(0.8),
      textTransform: "uppercase",
      color: C.brandDark,
    },
    bulletRow: { flexDirection: "row", marginBottom: u(2) },
    bullet: { width: u(8), color: C.muted },
    bulletText: { flex: 1 },
    medName: { fontWeight: 700, fontSize: u(10.5), color: C.ink },
    medGeneric: { fontSize: u(9), color: C.muted, marginTop: u(1) },
    medNote: { fontSize: u(9), color: C.ink2, marginTop: u(2) },
    banner: {
      borderWidth: 1,
      borderColor: C.warnBorder,
      padding: u(6),
      marginBottom: u(8),
    },
    bannerTitle: { fontWeight: 700, fontSize: u(9.5), color: C.warnText },
    bannerText: { fontSize: u(9), color: C.warnText, marginTop: u(1) },
  });
}

type Styles = ReturnType<typeof makeStyles>;

/* ---------- small pieces ---------- */

function Bullets({ items, s, u, size }: { items: React.ReactNode[]; s: Styles; u: U; size: number }) {
  return (
    <>
      {items.map((item, i) => (
        <View key={i} wrap={false} style={[s.bulletRow, { fontSize: u(size) }]}>
          <T style={s.bullet}>•</T>
          <T style={s.bulletText}>{item}</T>
        </View>
      ))}
    </>
  );
}

function examItems(content: RxContent): React.ReactNode[] {
  const exam = content.exam;
  if (!exam) return [];
  const out: React.ReactNode[] = [];
  if (exam.general) out.push(`${content.headings.generalSigns}${exam.general}`);
  for (const line of exam.abnormal) out.push(line);
  if (exam.normal) out.push(<T style={{ color: C.muted }}>{`${content.headings.normal}${exam.normal}`}</T>);
  return out;
}

function CalendarIcon({ size }: { size: number }) {
  return (
    <Svg viewBox="0 0 20 20" style={{ width: size, height: size }}>
      <Rect x="2.5" y="4" width="15" height="13.5" rx="2" fill="none" stroke={C.brandDark} strokeWidth={1.6} />
      <Path d="M2.5 8.5h15M6.5 2.2v3.6M13.5 2.2v3.6" fill="none" stroke={C.brandDark} strokeWidth={1.6} strokeLinecap="round" />
      <Path d="M6.5 12h2M11.5 12h2M6.5 14.8h2" fill="none" stroke={C.brandDark} strokeWidth={1.8} strokeLinecap="round" />
    </Svg>
  );
}

function SealIcon({ size }: { size: number }) {
  return (
    <Svg viewBox="0 0 20 20" style={{ width: size, height: size }}>
      <Circle cx="10" cy="10" r="8.2" fill="none" stroke={C.brandDark} strokeWidth={1.5} />
      <Path d="M6.2 10.3l2.5 2.5 5.2-5.4" fill="none" stroke={C.brandDark} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

/** The dose: the parsed pattern large (1 · 0 · 1 over Morn / Aft / Night), or the dosage as typed. */
function Dose({ m, u, valueSize, colWidth }: { m: RxContentMedication; u: U; valueSize: number; colWidth: number }) {
  if (!m.dose) return <T style={{ fontSize: u(10), fontWeight: 700, color: C.ink }}>{m.dosage}</T>;
  const p = m.dose;
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
      {p.values.map((v, i) => (
        <React.Fragment key={i}>
          {i > 0 && (
            <T
              style={{
                fontSize: u(valueSize - 2),
                color: C.zero,
                paddingTop: u(1),
              }}
            >
              ·
            </T>
          )}
          <View style={{ width: u(colWidth), alignItems: "center" }}>
            <T
              style={{
                fontSize: u(valueSize),
                fontWeight: isZeroDose(v) ? 400 : 700,
                color: isZeroDose(v) ? C.zero : C.ink,
                lineHeight: 1.1,
              }}
            >
              {v}
            </T>
            <T style={{ fontSize: u(9), color: C.muted, marginTop: u(1) }}>{p.labels[i]}</T>
          </View>
        </React.Fragment>
      ))}
      {p.unit && (
        <T
          style={{
            fontSize: u(9),
            color: C.ink2,
            paddingTop: u(3),
            marginLeft: u(2),
          }}
        >
          {p.unit}
        </T>
      )}
    </View>
  );
}

function Signature({ content, u, width }: { content: RxContent; u: U; width: number }) {
  const sig = content.signature;
  if (sig.kind === "draft") {
    return (
      <View
        style={{
          width: u(width),
          borderWidth: 1.25,
          borderColor: C.warnBorder,
          borderStyle: "dashed",
          padding: u(8),
          alignItems: "center",
        }}
      >
        <T
          style={{
            fontSize: u(11),
            fontWeight: 700,
            color: C.warnText,
            letterSpacing: u(0.5),
          }}
        >
          {sig.label}
        </T>
        <T style={{ fontSize: u(9), color: C.ink2, marginTop: u(2) }}>{sig.doctor}</T>
      </View>
    );
  }
  if (sig.kind === "blank") {
    return (
      <View style={{ width: u(width - 30) }}>
        <View style={{ height: u(46) }} />
        <T
          style={{
            borderTopWidth: 0.75,
            borderColor: "#475069",
            paddingTop: u(3),
            fontSize: u(9),
            color: C.ink2,
            textAlign: "center",
          }}
        >
          {sig.label}
        </T>
        <T
          style={{
            fontSize: u(9.5),
            fontWeight: 700,
            color: C.ink,
            textAlign: "center",
            marginTop: u(2),
          }}
        >
          {sig.doctor}
        </T>
        {sig.reg && <T style={{ fontSize: u(9), color: C.muted, textAlign: "center" }}>{sig.reg}</T>}
      </View>
    );
  }
  if (sig.kind === "image" && sig.image) {
    return (
      <View style={{ width: u(width), alignItems: "flex-end" }}>
        {/* eslint-disable-next-line jsx-a11y/alt-text -- react-pdf Image has no alt */}
        <Image src={sig.image} style={{ maxWidth: u(150), maxHeight: u(46), objectFit: "contain" }} />
        <T
          style={{
            alignSelf: "stretch",
            borderTopWidth: 0.75,
            borderColor: "#8a94a8",
            marginTop: u(2),
            paddingTop: u(3),
            fontSize: u(9),
            color: C.ink2,
            textAlign: "right",
          }}
        >
          {sig.line}
        </T>
      </View>
    );
  }
  return (
    <View
      style={{
        width: u(width),
        borderWidth: 1,
        borderColor: C.brandDark,
        borderRadius: u(6),
        paddingVertical: u(7),
        paddingHorizontal: u(9),
        flexDirection: "row",
        alignItems: "flex-start",
      }}
    >
      <View style={{ marginRight: u(7), marginTop: u(1) }}>
        <SealIcon size={u(20)} />
      </View>
      <View style={{ flex: 1 }}>
        <T
          style={{
            fontSize: u(9),
            color: C.brandDark,
            fontWeight: 700,
            letterSpacing: u(0.3),
            textTransform: "uppercase",
          }}
        >
          {sig.label}
        </T>
        <T
          style={{
            fontSize: u(10.5),
            fontWeight: 700,
            color: C.ink,
            marginTop: u(1),
          }}
        >
          {sig.doctor}
        </T>
        {sig.reg && <T style={{ fontSize: u(9), color: C.ink2, marginTop: u(1) }}>{sig.reg}</T>}
        {sig.signedAt && <T style={{ fontSize: u(9), color: C.ink2, marginTop: u(1) }}>{sig.signedAt}</T>}
      </View>
    </View>
  );
}

function FollowUp({ content, u, s, valueSize, stacked = false }: { content: RxContent; u: U; s: Styles; valueSize: number; stacked?: boolean }) {
  if (!content.followUp) return null;
  return (
    <View
      wrap={false}
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderWidth: 1,
        borderColor: C.brand,
        backgroundColor: C.tint,
        borderRadius: u(5),
        paddingVertical: u(6),
        paddingHorizontal: u(9),
        marginTop: stacked ? 0 : u(9),
      }}
    >
      <View style={{ marginRight: u(7) }}>
        <CalendarIcon size={u(15)} />
      </View>
      <View
        style={{
          flexDirection: stacked ? "column" : "row",
          alignItems: stacked ? "flex-start" : "center",
        }}
      >
        <T style={[s.h, { marginRight: u(7) }]}>{content.headings.followUp}</T>
        <T style={{ fontSize: u(valueSize), fontWeight: 700, color: C.ink }}>{content.followUp}</T>
      </View>
    </View>
  );
}

function Banners({ content, s }: { content: RxContent; s: Styles }) {
  return (
    <>
      {content.regenerated && (
        <View style={s.banner}>
          <T style={s.bannerTitle}>{content.regenerated}</T>
        </View>
      )}
      {content.amendment && (
        <View style={[s.banner, { backgroundColor: C.warnFill }]}>
          <T style={s.bannerTitle}>{content.amendment.title}</T>
          {content.amendment.reason && <T style={s.bannerText}>{content.amendment.reason}</T>}
        </View>
      )}
    </>
  );
}

/** The logo, inside a fixed box (aspect kept, never stretched, never taller than the box). */
function Logo({ content, u, box }: { content: RxContent; u: U; box: { w: number; h: number } }) {
  const logo = content.letterhead?.logo;
  if (!logo) return null;
  const size = fitLogo(logo, u(box.w), u(box.h));
  return (
    <View
      style={{
        width: size.width,
        height: u(box.h),
        marginRight: u(10),
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {/* eslint-disable-next-line jsx-a11y/alt-text -- react-pdf Image has no alt */}
      <Image src={logo.src} style={{ width: size.width, height: size.height }} />
    </View>
  );
}

interface LetterheadSizes {
  name: number;
  doctor: number;
  logo: { w: number; h: number };
  rule: number;
  pad: number;
}

/** The clinic (left, with the logo) and the doctor (right) on blank paper. */
function Letterhead({ content, u, sizes }: { content: RxContent; u: U; sizes: LetterheadSizes }) {
  const l = content.letterhead;
  if (!l) return null;
  const meta = { fontSize: u(9), color: C.muted, marginTop: u(1) };
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "flex-start",
        paddingBottom: u(sizes.pad),
        borderBottomWidth: sizes.rule,
        borderColor: C.brand,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", flex: 1 }}>
        <Logo content={content} u={u} box={sizes.logo} />
        <View style={{ flex: 1 }}>
          <T
            style={{
              fontSize: u(sizes.name),
              fontWeight: 700,
              color: C.ink,
              lineHeight: 1.15,
              marginBottom: u(2),
            }}
          >
            {l.clinicName}
          </T>
          {l.address && <T style={meta}>{l.address}</T>}
          {l.contact && <T style={meta}>{l.contact}</T>}
          {l.statutory && <T style={meta}>{l.statutory}</T>}
        </View>
      </View>
      <View style={{ marginLeft: u(12), maxWidth: "42%", alignItems: "flex-end" }}>
        <T
          style={{
            fontSize: u(sizes.doctor),
            fontWeight: 700,
            color: C.brandDark,
            textAlign: "right",
          }}
        >
          {l.doctorName}
        </T>
        {l.doctorQualifications && <T style={[meta, { textAlign: "right" }]}>{l.doctorQualifications}</T>}
        {l.doctorReg && <T style={[meta, { textAlign: "right" }]}>{l.doctorReg}</T>}
      </View>
    </View>
  );
}

function PatientStrip({ content, u, nameSize }: { content: RxContent; u: U; nameSize: number }) {
  const p = content.patient;
  const left = [p.ageSex, p.uhid, p.abha, p.phone].filter(Boolean).join(" · ");
  return (
    <View
      wrap={false}
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "flex-end",
        paddingVertical: u(6),
        borderBottomWidth: 0.5,
        borderColor: C.rule,
      }}
    >
      <View style={{ flex: 1, paddingRight: u(10) }}>
        <T style={{ fontSize: u(nameSize), fontWeight: 700, color: C.ink }}>{p.name}</T>
        {left ? <T style={{ fontSize: u(9.5), color: C.ink2, marginTop: u(1) }}>{left}</T> : null}
      </View>
      <View style={{ alignItems: "flex-end" }}>
        <T style={{ fontSize: u(10.5), fontWeight: 700, color: C.ink }}>{p.date}</T>
        <T style={{ fontSize: u(9), color: C.muted, marginTop: u(1) }}>{p.visitId}</T>
      </View>
    </View>
  );
}

function Section({ title, s, u, children, gap }: { title: string; s: Styles; u: U; children: React.ReactNode; gap: number }) {
  return (
    <View style={{ marginBottom: u(gap) }}>
      <T style={[s.h, { marginBottom: u(3) }]} minPresenceAhead={u(24)}>
        {title}
      </T>
      {children}
    </View>
  );
}

function Diagnoses({ content, u, size, inline = false }: { content: RxContent; u: U; size: number; inline?: boolean }) {
  return (
    <>
      {content.diagnoses.map((d, i) =>
        inline ? (
          <T
            key={i}
            wrap={false}
            style={{
              fontSize: u(size),
              fontWeight: 700,
              color: C.ink,
              marginBottom: u(2),
            }}
          >
            {d.name}
            {d.code ? <T style={{ fontSize: u(9), fontWeight: 400, color: C.muted }}>{`  ${d.code}`}</T> : null}
          </T>
        ) : (
          <View key={i} style={{ marginBottom: u(2) }} wrap={false}>
            <T style={{ fontSize: u(size), fontWeight: 700, color: C.ink }}>{d.name}</T>
            {d.code && <T style={{ fontSize: u(9), color: C.muted }}>{d.code}</T>}
          </View>
        )
      )}
    </>
  );
}

/* ---------- Design C: two-column compact (A4) ---------- */

function CompactMedRow({ m, u, s }: { m: RxContentMedication; u: U; s: Styles }) {
  return (
    <View
      wrap={false}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        paddingVertical: u(4.5),
        borderBottomWidth: 0.5,
        borderColor: C.rule2,
      }}
    >
      <T
        style={{
          width: u(16),
          fontSize: u(9.5),
          color: C.muted,
          paddingTop: u(1),
        }}
      >{`${m.n}.`}</T>
      <View style={{ flex: 1, paddingRight: u(6) }}>
        <T style={[s.medName, { fontSize: u(10) }]}>{m.name}</T>
        {m.generic && <T style={s.medGeneric}>{m.generic}</T>}
        {m.note && <T style={s.medNote}>{m.note}</T>}
      </View>
      <View style={{ width: u(94) }}>
        <Dose m={m} u={u} valueSize={12} colWidth={22} />
      </View>
      <View style={{ width: u(62), alignItems: "flex-end" }}>
        <T
          style={{
            fontSize: u(10),
            fontWeight: 700,
            color: C.ink,
            textAlign: "right",
          }}
        >
          {m.duration}
        </T>
        {m.timing ? <T style={{ fontSize: u(9.5), color: C.ink2, textAlign: "right" }}>{m.timing}</T> : null}
      </View>
    </View>
  );
}

/** The sidebar's sections, in order (the same order as the print view). */
export type SideKey = "vitals" | "complaints" | "exam" | "diagnosis" | "investigations" | "advice";
const SIDE_KEYS: SideKey[] = ["vitals", "complaints", "exam", "diagnosis", "investigations", "advice"];

/** Records the page a point of the layout lands on (the trial layout pass; see {@link layoutPrescription}). */
export type Probe = (key: string, page: number) => void;

function Marker({ probe, id }: { probe?: Probe; id: string }) {
  if (!probe) return null;
  return (
    <Text
      style={{ fontSize: 1, height: 0 }}
      render={({ pageNumber }) => {
        probe(id, pageNumber);
        return "";
      }}
    />
  );
}

function sideSection(key: SideKey, content: RxContent, u: U, s: Styles, wide: boolean): React.ReactNode {
  const size = 9.5;
  const h = content.headings;
  const body = (title: string, children: React.ReactNode) => (
    <Section title={title} s={s} u={u} gap={9}>
      {children}
    </Section>
  );
  switch (key) {
    case "vitals":
      if (content.vitals.length === 0) return null;
      return body(
        h.vitals,
        wide ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {content.vitals.map((v) => (
              <T
                key={v.label}
                style={{
                  marginRight: u(14),
                  fontSize: u(size),
                  color: C.muted,
                }}
              >
                {`${v.label} `}
                <T style={{ color: C.ink, fontWeight: 700 }}>{v.value}</T>
              </T>
            ))}
          </View>
        ) : (
          content.vitals.map((v) => (
            <View
              key={v.label}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                fontSize: u(size),
                marginBottom: u(1.5),
              }}
            >
              <T style={{ color: C.muted }}>{v.label}</T>
              <T style={{ fontWeight: 700, color: C.ink }}>{v.value}</T>
            </View>
          ))
        )
      );
    case "complaints":
      return content.complaints.length > 0 ? body(h.complaints, <Bullets items={content.complaints} s={s} u={u} size={size} />) : null;
    case "exam":
      return content.exam ? body(h.examination, <Bullets items={examItems(content)} s={s} u={u} size={size} />) : null;
    case "diagnosis":
      return content.diagnoses.length > 0 ? body(h.diagnosis, <Diagnoses content={content} u={u} size={10} />) : null;
    case "investigations":
      return content.investigations.length > 0 ? body(h.investigations, <Bullets items={content.investigations} s={s} u={u} size={size} />) : null;
    case "advice":
      return content.advice.length > 0 ? body(h.advice, <Bullets items={content.advice} s={s} u={u} size={size} />) : null;
  }
}

function CompactMedicines({
  content,
  meds,
  u,
  s,
  heading,
  probe,
}: {
  content: RxContent;
  meds: RxContentMedication[];
  u: U;
  s: Styles;
  heading: boolean;
  probe?: Probe;
}) {
  return (
    <>
      {meds.map((m, i) => (
        <View key={m.n} wrap={false}>
          {heading && i === 0 && (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                marginBottom: u(3),
              }}
            >
              <T
                style={{
                  fontSize: u(20),
                  color: C.brand,
                  marginRight: u(6),
                  lineHeight: 1,
                }}
              >
                ℞
              </T>
              <T style={s.h}>{content.headings.medicines}</T>
            </View>
          )}
          <CompactMedRow m={m} u={u} s={s} />
          <Marker probe={probe} id={`med:${m.n}`} />
        </View>
      ))}
    </>
  );
}

function CompactEnd({ content, u, s }: { content: RxContent; u: U; s: Styles }) {
  return (
    <View wrap={false}>
      <FollowUp content={content} u={u} s={s} valueSize={11} />
      <View
        style={{
          flexDirection: "row",
          justifyContent: "flex-end",
          marginTop: u(10),
        }}
      >
        <Signature content={content} u={u} width={205} />
      </View>
    </View>
  );
}

/**
 * How Design C meets a page break.
 *  - `columns`: the sidebar and the medicines side by side for the whole Rx; both columns flow onto later pages.
 *  - `split` (the PO's fallback, chosen by {@link layoutPrescription} whenever the Rx runs past page 1): the two columns hold page 1 only. The sidebar keeps
 *    the sections that end on page 1 (`side`), the main column the medicines up to `splitAt`; below them, full width under the continuation line, come the
 *    remaining medicines, then the remaining sections, then the follow-up and the signature.
 */
export type CompactBreak = { mode: "columns" } | { mode: "split"; splitAt: number; side: SideKey[] };

function CompactBody({ content, u, s, brk, probe }: { content: RxContent; u: U; s: Styles; brk: CompactBreak; probe?: Probe }) {
  const splitAt = brk.mode === "split" ? brk.splitAt : content.medications.length;
  const sideKeys = brk.mode === "split" ? SIDE_KEYS.filter((k) => brk.side.includes(k)) : SIDE_KEYS;
  const belowKeys = brk.mode === "split" ? SIDE_KEYS.filter((k) => !brk.side.includes(k)) : [];
  const inColumn = content.medications.slice(0, splitAt);
  const below = content.medications.slice(splitAt);
  const split = brk.mode === "split";
  return (
    <>
      <View style={{ flexDirection: "row" }}>
        <View
          style={{
            width: "31%",
            backgroundColor: C.soft,
            borderRightWidth: 0.5,
            borderColor: C.rule,
            paddingTop: u(8),
            paddingLeft: u(7),
            paddingRight: u(7),
          }}
        >
          {sideKeys.map((k) => (
            <React.Fragment key={k}>
              {sideSection(k, content, u, s, false)}
              <Marker probe={probe} id={`side:${k}`} />
            </React.Fragment>
          ))}
        </View>
        <View style={{ flex: 1, paddingTop: u(8), paddingLeft: u(10) }}>
          <CompactMedicines content={content} meds={inColumn} u={u} s={s} heading probe={probe} />
          {!split && <CompactEnd content={content} u={u} s={s} />}
        </View>
      </View>
      {split && (
        <View style={{ paddingTop: u(6) }}>
          <CompactMedicines content={content} meds={below} u={u} s={s} heading={false} />
          {belowKeys.length > 0 && (
            <View
              style={{
                marginTop: u(10),
                flexDirection: "row",
                flexWrap: "wrap",
                justifyContent: "space-between",
              }}
            >
              {belowKeys.map((k) => (
                <View
                  key={k}
                  style={{
                    width: k === "advice" || k === "exam" ? "100%" : "48.5%",
                  }}
                >
                  {sideSection(k, content, u, s, true)}
                </View>
              ))}
            </View>
          )}
          <CompactEnd content={content} u={u} s={s} />
        </View>
      )}
    </>
  );
}

/* ---------- Design A: clean clinical (A5) ---------- */

function ClinicalMedRow({ m, u, s }: { m: RxContentMedication; u: U; s: Styles }) {
  return (
    <View
      wrap={false}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        paddingVertical: u(6),
        borderBottomWidth: 0.5,
        borderColor: C.rule2,
      }}
    >
      <T
        style={{
          width: u(16),
          fontSize: u(10),
          color: C.muted,
          paddingTop: u(1),
        }}
      >{`${m.n}.`}</T>
      <View style={{ flex: 1, paddingRight: u(8) }}>
        <T style={s.medName}>{m.name}</T>
        {m.generic && <T style={s.medGeneric}>{m.generic}</T>}
        {m.note && <T style={s.medNote}>{m.note}</T>}
      </View>
      <View style={{ width: u(104) }}>
        <Dose m={m} u={u} valueSize={13} colWidth={23} />
      </View>
      <T
        style={{
          width: u(58),
          fontSize: u(10),
          color: C.ink,
          paddingTop: u(1),
        }}
      >
        {m.timing}
      </T>
      <T
        style={{
          width: u(52),
          fontSize: u(10),
          fontWeight: 700,
          color: C.ink,
          textAlign: "right",
          paddingTop: u(1),
        }}
      >
        {m.duration}
      </T>
    </View>
  );
}

function TwoUp({ left, right, u }: { left: React.ReactNode; right: React.ReactNode; u: U }) {
  if (!left && !right) return null;
  if (!left || !right) return <View style={{ marginBottom: u(10) }}>{left ?? right}</View>;
  return (
    <View style={{ flexDirection: "row", marginBottom: u(10) }}>
      <View style={{ flex: 1 }}>{left}</View>
      <View style={{ flex: 1, marginLeft: u(16) }}>{right}</View>
    </View>
  );
}

function ClinicalBody({ content, u, s }: { content: RxContent; u: U; s: Styles }) {
  const size = 10;
  const ruleHead = (t: string) => (
    <T
      style={[
        s.h,
        {
          marginBottom: u(4),
          paddingBottom: u(2),
          borderBottomWidth: 0.5,
          borderColor: C.rule2,
        },
      ]}
      minPresenceAhead={u(24)}
    >
      {t}
    </T>
  );
  const list = (title: string, items: React.ReactNode[]) =>
    items.length > 0 ? (
      <View>
        {ruleHead(title)}
        <Bullets items={items} s={s} u={u} size={size} />
      </View>
    ) : null;
  return (
    <>
      {content.vitals.length > 0 ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            paddingVertical: u(6),
            borderBottomWidth: 0.5,
            borderColor: C.rule,
            marginBottom: u(10),
          }}
        >
          {content.vitals.map((v) => (
            <T key={v.label} style={{ marginRight: u(14), fontSize: u(9.5), color: C.muted }}>
              {`${v.label} `}
              <T style={{ color: C.ink, fontWeight: 700, fontSize: u(10) }}>{v.value}</T>
            </T>
          ))}
        </View>
      ) : (
        <View style={{ height: u(8) }} />
      )}
      <TwoUp left={list(content.headings.complaints, content.complaints)} right={list(content.headings.examination, examItems(content))} u={u} />
      {content.diagnoses.length > 0 && (
        <View style={{ marginBottom: u(12) }}>
          {ruleHead(content.headings.diagnosis)}
          <Diagnoses content={content} u={u} size={11} inline />
        </View>
      )}
      {/* The ℞ heading never sits alone at the foot of a page: it travels with the first medicine. */}
      <View wrap={false}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-end",
            borderBottomWidth: 0.75,
            borderColor: C.ink2,
            paddingBottom: u(3),
          }}
        >
          <T
            style={{
              fontSize: u(24),
              color: C.brand,
              marginRight: u(8),
              lineHeight: 1,
            }}
          >
            ℞
          </T>
          <View
            style={{
              flex: 1,
              flexDirection: "row",
              fontSize: u(9),
              color: C.muted,
              paddingBottom: u(1),
            }}
          >
            <T style={{ flex: 1 }}>{content.headings.medicines}</T>
            <T style={{ width: u(104) }}>Dose</T>
            <T style={{ width: u(58) }}>When</T>
            <T style={{ width: u(52), textAlign: "right" }}>For</T>
          </View>
        </View>
        {content.medications[0] && <ClinicalMedRow m={content.medications[0]} u={u} s={s} />}
      </View>
      {content.medications.slice(1).map((m) => (
        <ClinicalMedRow key={m.n} m={m} u={u} s={s} />
      ))}
      <View style={{ height: u(10) }} />
      <TwoUp left={list(content.headings.investigations, content.investigations)} right={list(content.headings.advice, content.advice)} u={u} />
      {/* The follow-up and the signature share one row on A5 (the page is short): kept together, never split. */}
      <View
        wrap={false}
        style={{
          flexDirection: "row",
          alignItems: "flex-end",
          justifyContent: "space-between",
          marginTop: u(6),
        }}
      >
        <View style={{ flex: 1, marginRight: u(12) }}>
          <FollowUp content={content} u={u} s={s} valueSize={12} stacked />
        </View>
        <Signature content={content} u={u} width={205} />
      </View>
    </>
  );
}

/* ---------- the document ---------- */

export interface PrescriptionDocumentOptions {
  /** Design C only: how the two columns meet a page break (see {@link CompactBreak}). Default: columns. */
  compactBreak?: CompactBreak;
  /** The layout pass only: told the page each medicine row and each sidebar section ends on. */
  probe?: Probe;
}

export function PrescriptionDocument({ payload, options = {} }: { payload: PrescriptionPdfPayload; options?: PrescriptionDocumentOptions }) {
  registerRxPdfFonts();
  const content = buildRxContent(payload, { output: "pdf" });
  const { scale } = PAPER[content.paper];
  const u = scaler(scale);
  const s = makeStyles(u);
  const { top: marginTop, bottom: marginBottom } = effectiveMargins(payload);
  const compact = content.design === "compact";
  const side = compact ? 28 : 32;

  // Blank paper: the design margins. Pre-printed: the page starts below the clinic's top margin (with room for the continuation line of page 2 onward)
  // and ends above its bottom margin (with room for the footer), so nothing is printed over the stationery.
  const page = {
    paddingTop: content.preprinted ? marginTop + u(18) : u(32),
    paddingBottom: content.preprinted ? marginBottom + u(24) : u(38),
    paddingLeft: u(side),
    paddingRight: u(side),
    fontFamily: PDF_RX_SANS,
    fontSize: u(10),
    color: C.ink,
    lineHeight: 1.3,
    backgroundColor: "#FFFFFF",
  };
  const continuationTop = content.preprinted ? marginTop : u(12);
  const footerBottom = content.preprinted ? marginBottom + u(3) : u(14);
  // The footer is placed from the top: a fixed box positioned by `bottom` lands off the page when the body splits a row across pages (react-pdf 4).
  const footerHeight = u(16);
  const footerTop = PAPER[content.paper].height - footerBottom - footerHeight;

  const signedAt = payload.signed_at ? new Date(payload.signed_at) : null;
  const stamp = signedAt && !Number.isNaN(signedAt.getTime()) ? signedAt : new Date();
  const smallLine = { fontSize: u(9), color: C.muted };

  return (
    <Document title={content.title} creationDate={stamp} modificationDate={stamp}>
      <Page size={content.paper} style={page}>
        {/* The continuation line (page 2 and later): clinic, patient and date on the left, the page on the right. */}
        <View
          fixed
          style={{
            position: "absolute",
            top: continuationTop,
            left: u(side),
            right: u(side),
            flexDirection: "row",
            justifyContent: "space-between",
          }}
        >
          <T
            style={[smallLine, { flex: 1, marginRight: u(8) }]}
            // One line only: react-pdf honours `maxLines`, its types do not declare it.
            {...({ maxLines: 1 } as object)}
            render={({ pageNumber, totalPages }) => content.continuation(pageNumber, totalPages).left}
          />
          <T style={smallLine} render={({ pageNumber, totalPages }) => content.continuation(pageNumber, totalPages).right} />
        </View>

        {/* Drawn before the body: a fixed box after a body whose rows split across pages is misplaced by react-pdf 4. */}
        {/* The footer (every page): the product line (blank paper only) and "Rx v{n} · Page x of y". */}
        <View
          fixed
          style={{
            position: "absolute",
            top: footerTop,
            left: u(side),
            right: u(side),
            flexDirection: "row",
            justifyContent: "space-between",
            borderTopWidth: 0.5,
            borderColor: C.rule,
            paddingTop: u(4),
          }}
        >
          <T style={smallLine}>{content.footerLeft}</T>
          <T style={smallLine} render={({ pageNumber, totalPages }) => content.pageLine(pageNumber, totalPages)} />
        </View>

        <Banners content={content} s={s} />
        <Letterhead
          content={content}
          u={u}
          sizes={
            compact
              ? {
                  name: 15,
                  doctor: 11,
                  logo: { w: 120, h: 40 },
                  rule: 1.25,
                  pad: 6,
                }
              : {
                  name: 17,
                  doctor: 12,
                  logo: { w: 110, h: 36 },
                  rule: 1.5,
                  pad: 8,
                }
          }
        />
        <PatientStrip content={content} u={u} nameSize={compact ? 11 : 12} />
        {compact ? (
          <CompactBody content={content} u={u} s={s} brk={options.compactBreak ?? { mode: "columns" }} probe={options.probe} />
        ) : (
          <ClinicalBody content={content} u={u} s={s} />
        )}
      </Page>
    </Document>
  );
}
