import React from "react";
import { Circle, Document, Image, Page, Path, Rect, StyleSheet, Svg, Text, View } from "@react-pdf/renderer";
import { PDF_RX_SANS, registerRxPdfFonts } from "@/lib/pdf/fonts";
import { buildRxContent, type RxContent, type RxContentMedication } from "./content";
import { isZeroDose } from "./dose";
import { effectiveMargins, PAPER } from "./layout";
import { fitLogo, type RxLogo } from "./logo";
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


/** The signature image (or the logo) drawn at an explicit size inside a box: aspect kept, never stretched, never larger than the box. */
function FittedImage({ img, w, h }: { img: RxLogo; w: number; h: number }) {
  const size = fitLogo(img, w, h);
  // eslint-disable-next-line jsx-a11y/alt-text -- react-pdf Image has no alt
  return <Image src={img.src} style={{ width: size.width, height: size.height }} />;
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
  if (sig.kind === "blank" || sig.kind === "pen-image") {
    return (
      <View style={{ width: u(width - 30) }}>
        <View style={{ height: u(46), alignItems: "center", justifyContent: "flex-end" }}>
          {sig.kind === "pen-image" && sig.image ? <FittedImage img={sig.image} w={u(150)} h={u(44)} /> : null}
        </View>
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
        <FittedImage img={sig.image} w={u(150)} h={u(46)} />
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

/** The logo box of each paper (PO 2026-12-20: "strictly adhere to size"), in points before the paper's scale: A4 120 × 40, A5 110 × 36 (99 × 32.4). */
export const RX_LOGO_BOX = { A4: { w: 120, h: 40 }, A5: { w: 110, h: 36 } } as const;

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
  /** A5 (Fix 2, PO 2026-12-20): one line of address and contact, the doctor's qualifications and Reg. No. on one line, so the header stays short. */
  compact: boolean;
}

/** The clinic (left, with the logo) and the doctor (right) on blank paper. */
function Letterhead({ content, u, sizes }: { content: RxContent; u: U; sizes: LetterheadSizes }) {
  const l = content.letterhead;
  if (!l) return null;
  const meta = { fontSize: u(9), color: C.muted, marginTop: u(1) };
  const clinicLines = sizes.compact ? [[l.address, l.contact].filter(Boolean).join(" · ") || null, l.statutory] : [l.address, l.contact, l.statutory];
  const doctorLines = sizes.compact ? [[l.doctorQualifications, l.doctorReg].filter(Boolean).join(" · ") || null] : [l.doctorQualifications, l.doctorReg];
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
              marginBottom: u(sizes.compact ? 1 : 2),
            }}
          >
            {l.clinicName}
          </T>
          {clinicLines.map((line, i) => (line ? <T key={i} style={meta}>{line}</T> : null))}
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
        {doctorLines.map((line, i) => (line ? <T key={i} style={[meta, { textAlign: "right" }]}>{line}</T> : null))}
      </View>
    </View>
  );
}

function PatientStrip({ content, u, nameSize, pad }: { content: RxContent; u: U; nameSize: number; pad: number }) {
  const p = content.patient;
  const left = [p.ageSex, p.uhid, p.abha, p.phone].filter(Boolean).join(" · ");
  return (
    <View
      wrap={false}
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "flex-end",
        paddingVertical: u(pad),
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

/* ---------- lists, and the tail that travels with the signature ---------- */

/**
 * A titled list of rows (each row already laid out and never split). The sections of both designs are lists, so the keep-together rule (Fix 1, PO
 * 2026-12-20) can take the last rows of whatever comes last and put them in one unbreakable group with the follow-up and the signature: the signature is
 * never stranded alone on a page, it always carries the last lines of the prescription with it.
 */
interface RxList {
  key: string;
  title: string;
  rows: React.ReactNode[];
  /** `side`: a heading in the brand colour (Design C); `rule`: the same heading over a thin rule (Design A). */
  heading: "side" | "rule";
  gap: number;
}

/** The rows that travel with the signature: the last two, or the whole list (with its heading) when it has three rows or fewer. */
export const RX_TAIL_ROWS = 2;
export const RX_TAIL_WHOLE_LIST = 3;

function tailCut(rows: number): number {
  return rows <= RX_TAIL_WHOLE_LIST ? 0 : rows - RX_TAIL_ROWS;
}

function ListHeading({ list, s, u }: { list: RxList; s: Styles; u: U }) {
  if (list.heading === "rule") {
    return (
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
        {list.title}
      </T>
    );
  }
  return (
    <T style={[s.h, { marginBottom: u(3) }]} minPresenceAhead={u(24)}>
      {list.title}
    </T>
  );
}

/** Rows `from`..`to` of a list; the heading only when `from` is 0. The bottom gap only after the list's last row. */
function ListPart({ list, from, to, s, u }: { list: RxList; from: number; to: number; s: Styles; u: U }) {
  if (to <= from && from > 0) return null;
  const last = to >= list.rows.length;
  return (
    <View style={{ marginBottom: last ? u(list.gap) : 0 }}>
      {from === 0 && <ListHeading list={list} s={s} u={u} />}
      {list.rows.slice(from, to)}
    </View>
  );
}

function bulletRows(items: React.ReactNode[], s: Styles, u: U, size: number): React.ReactNode[] {
  return items.map((item, i) => (
    <View key={i} wrap={false} style={[s.bulletRow, { fontSize: u(size) }]}>
      <T style={s.bullet}>•</T>
      <T style={s.bulletText}>{item}</T>
    </View>
  ));
}

function diagnosisRows(content: RxContent, u: U, size: number, inline: boolean): React.ReactNode[] {
  return content.diagnoses.map((d, i) =>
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
  );
}

/**
 * A block of the page: one list full width, two lists side by side, or medicine rows. The last block of a prescription is cut in two: the head stays
 * where it flows, the tail goes into the unbreakable end group (see {@link EndGroup}).
 */
type Block =
  | { kind: "list"; list: RxList }
  | { kind: "pair"; left: RxList | null; right: RxList | null; gap: number }
  | { kind: "rows"; rows: React.ReactNode[] };

function BlockView({ block, s, u, part }: { block: Block; s: Styles; u: U; part: "all" | "head" | "tail" }) {
  if (block.kind === "rows") {
    const cut = part === "all" ? block.rows.length : Math.max(0, block.rows.length - 1);
    const rows = part === "tail" ? block.rows.slice(cut) : block.rows.slice(0, cut);
    return rows.length > 0 ? <>{rows}</> : null;
  }
  if (block.kind === "list") {
    const cut = part === "all" ? block.list.rows.length : tailCut(block.list.rows.length);
    return part === "tail" ? (
      <ListPart list={block.list} from={cut} to={block.list.rows.length} s={s} u={u} />
    ) : cut > 0 || part === "all" ? (
      <ListPart list={block.list} from={0} to={cut} s={s} u={u} />
    ) : null;
  }
  // A pair: only the longer column's last rows travel (the shorter one ends higher on the page); a pair of short lists travels whole.
  const { left, right } = block;
  const longer = (left?.rows.length ?? 0) >= (right?.rows.length ?? 0) ? "left" : "right";
  const longest = Math.max(left?.rows.length ?? 0, right?.rows.length ?? 0);
  const whole = part !== "all" && longest <= RX_TAIL_WHOLE_LIST;
  const range = (list: RxList | null, side: "left" | "right"): [number, number] | null => {
    if (!list) return null;
    const n = list.rows.length;
    if (part === "all") return [0, n];
    if (whole) return part === "tail" ? [0, n] : null;
    if (side !== longer) return part === "head" ? [0, n] : null;
    const cut = tailCut(n);
    return part === "head" ? [0, cut] : [cut, n];
  };
  const l = range(left, "left");
  const r = range(right, "right");
  if (!l && !r) return null;
  const col = (list: RxList | null, rg: [number, number] | null) =>
    list && rg ? <ListPart list={list} from={rg[0]} to={rg[1]} s={s} u={u} /> : null;
  if (!left || !right) {
    return <View style={{ marginBottom: 0 }}>{col(left ?? right, l ?? r)}</View>;
  }
  return (
    <View style={{ flexDirection: "row" }}>
      <View style={{ flex: 1 }}>{col(left, l)}</View>
      <View style={{ flex: 1, marginLeft: u(block.gap) }}>{col(right, r)}</View>
    </View>
  );
}

/** The blocks in order, with the last one cut: everything but its tail flows, the tail and the end are one unbreakable group. */
function BlocksWithEnd({ blocks, s, u, end }: { blocks: Block[]; s: Styles; u: U; end: React.ReactNode }) {
  const last = blocks[blocks.length - 1];
  return (
    <>
      {blocks.slice(0, -1).map((b, i) => (
        <BlockView key={i} block={b} s={s} u={u} part="all" />
      ))}
      {last && <BlockView block={last} s={s} u={u} part="head" />}
      <EndGroup>
        {last && <BlockView block={last} s={s} u={u} part="tail" />}
        {end}
      </EndGroup>
    </>
  );
}

/** Fix 1 (PO 2026-12-20): the last lines, the follow-up and the signature move to the next page together or not at all. */
function EndGroup({ children }: { children: React.ReactNode }) {
  return <View wrap={false}>{children}</View>;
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

/** Records the page a point of the layout lands on (the layout pass of `render.ts`). */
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

/** A section of Design C as a list: narrow (the sidebar) or wide (below the columns, page 2 of a long Rx). Null when it has nothing. */
function sideList(key: SideKey, content: RxContent, u: U, s: Styles, wide: boolean): RxList | null {
  const size = 9.5;
  const h = content.headings;
  const list = (title: string, rows: React.ReactNode[]): RxList | null => (rows.length > 0 ? { key, title, rows, heading: "side", gap: 9 } : null);
  switch (key) {
    case "vitals":
      if (content.vitals.length === 0) return null;
      return list(h.vitals, wide ? [<VitalsWide key="v" content={content} u={u} size={size} />] : vitalRows(content, u, size));
    case "complaints":
      return list(h.complaints, bulletRows(content.complaints, s, u, size));
    case "exam":
      return list(h.examination, bulletRows(examItems(content), s, u, size));
    case "diagnosis":
      return list(h.diagnosis, diagnosisRows(content, u, 10, false));
    case "investigations":
      return list(h.investigations, bulletRows(content.investigations, s, u, size));
    case "advice":
      return list(h.advice, bulletRows(content.advice, s, u, size));
  }
}

function VitalsWide({ content, u, size }: { content: RxContent; u: U; size: number }) {
  return (
    <View wrap={false} style={{ flexDirection: "row", flexWrap: "wrap" }}>
      {content.vitals.map((v) => (
        <T key={v.label} style={{ marginRight: u(14), fontSize: u(size), color: C.muted }}>
          {`${v.label} `}
          <T style={{ color: C.ink, fontWeight: 700 }}>{v.value}</T>
        </T>
      ))}
    </View>
  );
}

function vitalRows(content: RxContent, u: U, size: number): React.ReactNode[] {
  return content.vitals.map((v) => (
    <View
      key={v.label}
      wrap={false}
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
  ));
}

function MedsHeading({ content, u, s }: { content: RxContent; u: U; s: Styles }) {
  return (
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
  );
}

/** Medicine rows of Design C; the ℞ heading rides with the first row (never alone at the foot of a page). */
function compactMedRows(content: RxContent, meds: RxContentMedication[], u: U, s: Styles, heading: boolean, probe?: Probe): React.ReactNode[] {
  return meds.map((m, i) => (
    <View key={m.n} wrap={false}>
      {heading && i === 0 && <MedsHeading content={content} u={u} s={s} />}
      <CompactMedRow m={m} u={u} s={s} />
      <Marker probe={probe} id={`med:${m.n}`} />
    </View>
  ));
}

function CompactEnd({ content, u, s }: { content: RxContent; u: U; s: Styles }) {
  return (
    <>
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
    </>
  );
}

/**
 * How Design C meets a page break.
 *  - `columns`: the sidebar and the medicines side by side; chosen only when everything, the follow-up and the signature included, ends on page 1.
 *  - `split` (the PO's fallback, chosen by `compactBreakOf` whenever the Rx runs past page 1): the two columns hold page 1 only. The sidebar keeps the
 *    sections that end on page 1 (`side`), the main column the medicines up to `splitAt`; below them, full width, come the remaining medicines, then the
 *    remaining sections (diagnosis and investigations side by side, advice full width), then the follow-up and the signature with the last lines.
 */
export type CompactBreak = { mode: "columns" } | { mode: "split"; splitAt: number; side: SideKey[] };

/** Design C's wide sections below the columns: two half-width sections side by side; the examination and the advice full width. */
function wideBlocks(keys: SideKey[], content: RxContent, u: U, s: Styles): Block[] {
  const blocks: Block[] = [];
  let pending: RxList | null = null;
  const flush = () => {
    if (pending) blocks.push({ kind: "pair", left: pending, right: null, gap: 16 });
    pending = null;
  };
  for (const k of keys) {
    const list = sideList(k, content, u, s, true);
    if (!list) continue;
    if (k === "exam" || k === "advice") {
      flush();
      blocks.push({ kind: "list", list });
    } else if (pending) {
      blocks.push({ kind: "pair", left: pending, right: list, gap: 16 });
      pending = null;
    } else {
      pending = list;
    }
  }
  flush();
  return blocks;
}

function CompactBody({ content, u, s, brk, probe }: { content: RxContent; u: U; s: Styles; brk: CompactBreak; probe?: Probe }) {
  const split = brk.mode === "split";
  let splitAt = split ? Math.min(brk.splitAt, content.medications.length) : content.medications.length;
  const sideKeys = split ? SIDE_KEYS.filter((k) => brk.side.includes(k)) : SIDE_KEYS;
  const belowKeys = split ? SIDE_KEYS.filter((k) => !brk.side.includes(k)) : [];
  const below = wideBlocks(belowKeys, content, u, s);
  // Fix 1: when nothing at all is left for below the columns, the last medicine comes down to travel with the follow-up and the signature.
  if (split && splitAt >= content.medications.length && below.length === 0) splitAt = Math.max(0, content.medications.length - 1);
  const inColumn = content.medications.slice(0, splitAt);
  const belowMeds = content.medications.slice(splitAt);
  const end = (
    <>
      <CompactEnd content={content} u={u} s={s} />
      <Marker probe={probe} id="end" />
    </>
  );
  const columnRows = compactMedRows(content, inColumn, u, s, true, probe);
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
          {sideKeys.map((k) => {
            const list = sideList(k, content, u, s, false);
            return (
              <React.Fragment key={k}>
                {list && <ListPart list={list} from={0} to={list.rows.length} s={s} u={u} />}
                <Marker probe={probe} id={`side:${k}`} />
              </React.Fragment>
            );
          })}
        </View>
        <View style={{ flex: 1, paddingTop: u(8), paddingLeft: u(10) }}>
          {split ? columnRows : <BlocksWithEnd blocks={[{ kind: "rows", rows: columnRows }]} s={s} u={u} end={end} />}
        </View>
      </View>
      {split && (
        <View style={{ paddingTop: u(6) }}>
          <BlocksWithEnd
            blocks={[
              ...(belowMeds.length > 0 ? [{ kind: "rows" as const, rows: compactMedRows(content, belowMeds, u, s, inColumn.length === 0) }] : []),
              ...(belowMeds.length > 0 && below.length > 0 ? [{ kind: "rows" as const, rows: [<View key="gap" style={{ height: u(10) }} />] }] : []),
              ...below,
            ]}
            s={s}
            u={u}
            end={end}
          />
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
        paddingVertical: u(5),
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

function ClinicalMedsHeading({ content, u }: { content: RxContent; u: U }) {
  return (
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
  );
}

function ClinicalBody({ content, u, s }: { content: RxContent; u: U; s: Styles }) {
  const size = 10;
  const list = (key: string, title: string, rows: React.ReactNode[], gap = 10): RxList | null =>
    rows.length > 0 ? { key, title, rows, heading: "rule", gap } : null;
  const pair = (left: RxList | null, right: RxList | null): Block[] => (left || right ? [{ kind: "pair", left, right, gap: 16 }] : []);
  // The ℞ heading never sits alone at the foot of a page: it travels with the first medicine.
  const medRows = content.medications.map((m, i) =>
    i === 0 ? (
      <View key={m.n} wrap={false}>
        <ClinicalMedsHeading content={content} u={u} />
        <ClinicalMedRow m={m} u={u} s={s} />
      </View>
    ) : (
      <ClinicalMedRow key={m.n} m={m} u={u} s={s} />
    )
  );
  if (medRows.length === 0) medRows.push(<ClinicalMedsHeading key="h" content={content} u={u} />);
  const diagnosis = list("diagnosis", content.headings.diagnosis, diagnosisRows(content, u, 11, true), 10);
  const blocks: Block[] = [
    ...pair(list("complaints", content.headings.complaints, bulletRows(content.complaints, s, u, size)), list("exam", content.headings.examination, bulletRows(examItems(content), s, u, size))),
    ...(diagnosis ? [{ kind: "list" as const, list: diagnosis }] : []),
    { kind: "rows", rows: [...medRows, <View key="gap" style={{ height: u(8) }} />] },
    ...pair(list("investigations", content.headings.investigations, bulletRows(content.investigations, s, u, size)), list("advice", content.headings.advice, bulletRows(content.advice, s, u, size))),
  ];
  // The medicines' trailing gap is a row of its own: when the medicines come last, the last medicine (not the gap) travels with the signature.
  if (blocks[blocks.length - 1]?.kind === "rows") {
    const last = blocks[blocks.length - 1] as { kind: "rows"; rows: React.ReactNode[] };
    last.rows = last.rows.slice(0, -1);
  }
  return (
    <>
      {content.vitals.length > 0 ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            paddingVertical: u(5),
            borderBottomWidth: 0.5,
            borderColor: C.rule,
            marginBottom: u(8),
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
      <BlocksWithEnd
        blocks={blocks}
        s={s}
        u={u}
        end={
          // The follow-up and the signature share one row on A5 (the page is short).
          <View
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
        }
      />
    </>
  );
}

/* ---------- the document ---------- */

export interface PrescriptionDocumentOptions {
  /** Design C only: how the two columns meet a page break (see {@link CompactBreak}). Default: columns. */
  compactBreak?: CompactBreak;
  /** The layout pass only: told the page each medicine row, each sidebar section and the end ends on. */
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
    paddingTop: content.preprinted ? marginTop + u(18) : u(compact ? 32 : 28),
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
              ? { name: 15, doctor: 11, logo: RX_LOGO_BOX.A4, rule: 1.25, pad: 6, compact: false }
              : { name: 14, doctor: 11.5, logo: RX_LOGO_BOX.A5, rule: 1.25, pad: 5, compact: true }
          }
        />
        <PatientStrip content={content} u={u} nameSize={compact ? 11 : 12} pad={compact ? 6 : 5} />
        {compact ? (
          <CompactBody content={content} u={u} s={s} brk={options.compactBreak ?? { mode: "columns" }} probe={options.probe} />
        ) : (
          <ClinicalBody content={content} u={u} s={s} />
        )}
      </Page>
    </Document>
  );
}
