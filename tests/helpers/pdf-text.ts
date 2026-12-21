/**
 * The text a PDF shows on its pages, for assertions on rendered bytes (V2-09a 09A-06a, review S-8). No dependency: every content stream is inflated with
 * node:zlib, and the strings of the text-showing operators (`Tj`, `TJ`) are decoded. @react-pdf/renderer (pdfkit) writes the standard fonts as hex
 * strings of their WinAnsi codes, split by kerning numbers inside a TJ array; the segments of one array are joined, so a line reads as typed.
 * Good enough for the Latin text this app prints; not a general PDF parser.
 *
 * V2-10 10-05 (F-1): an embedded font (the receipt's IBM Plex Sans, for ₹ and U+2212) is a Type0 font with Identity-H codes (two bytes per glyph); its
 * `/ToUnicode` CMap is read and the codes of a run drawn in that font (`/Fn size Tf`) are mapped back to text. Standard fonts keep the WinAnsi decoding.
 */
import { inflateSync } from "node:zlib";

function decodeLiteral(s: string): string {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_m, esc: string) => {
    const map: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
    return map[esc] ?? String.fromCharCode(parseInt(esc, 8));
  });
}

function decodeHex(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  let out = "";
  for (let i = 0; i + 1 < clean.length; i += 2) out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
  return out;
}

type CMap = Map<number, string>;
/** The text state carried across a content stream: the font of the runs (`Tf`). */
interface FontState {
  font: string | null;
}

function decodeCid(hex: string, cmap: CMap): string {
  const clean = hex.replace(/\s+/g, "");
  let out = "";
  for (let i = 0; i + 3 < clean.length; i += 4) out += cmap.get(parseInt(clean.slice(i, i + 4), 16)) ?? "\uFFFD";
  return out;
}

/**
 * The decoded strings of one content stream, one entry per Tj / TJ operator. `fonts` maps a font resource name (`F2`) to its ToUnicode CMap (embedded
 * fonts only); `state` carries the current font from one call to the next.
 */
function showText(content: string, fonts: ReadonlyMap<string, CMap> = new Map(), state: FontState = { font: null }): string[] {
  const lines: string[] = [];
  const op = /\/([A-Za-z0-9_.+-]+)\s+[-\d.]+\s+Tf|\[((?:[^\]\\]|\\.)*)\]\s*TJ|(<[0-9A-Fa-f\s]*>|\((?:[^()\\]|\\.)*\))\s*Tj/g;
  for (const m of content.matchAll(op)) {
    if (m[1] !== undefined) {
      state.font = m[1];
      continue;
    }
    const cmap = state.font ? fonts.get(state.font) : undefined;
    const body = m[2] ?? m[3] ?? "";
    let text = "";
    for (const part of body.matchAll(/<([0-9A-Fa-f\s]*)>|\(((?:[^()\\]|\\.)*)\)/g)) {
      if (part[1] !== undefined) text += cmap ? decodeCid(part[1], cmap) : decodeHex(part[1]);
      else text += decodeLiteral(part[2] ?? "");
    }
    lines.push(text);
  }
  return lines;
}

/** The objects of a PDF: number → dictionary text and (inflated) stream text. Enough for the font resources pdfkit writes. */
function pdfObjects(pdf: Buffer): Map<number, { dict: string; stream: string | null }> {
  const raw = pdf.toString("latin1");
  const out = new Map<number, { dict: string; stream: string | null }>();
  for (const m of raw.matchAll(/(?:^|\n)(\d+) 0 obj\b/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = raw.indexOf("endobj", start);
    if (end < 0) continue;
    const body = raw.slice(start, end);
    const streamAt = body.search(/stream\r?\n/);
    if (streamAt < 0) {
      out.set(Number(m[1]), { dict: body, stream: null });
      continue;
    }
    const dataStart = start + streamAt + (body.slice(streamAt).startsWith("stream\r\n") ? 8 : 7);
    const dataEnd = raw.indexOf("endstream", dataStart);
    const bytes = pdf.subarray(dataStart, dataEnd);
    let stream: string;
    try {
      stream = inflateSync(bytes).toString("latin1");
    } catch {
      stream = bytes.toString("latin1");
    }
    out.set(Number(m[1]), { dict: body.slice(0, streamAt), stream });
  }
  return out;
}

/** A ToUnicode CMap (`bfchar` and `bfrange`, both forms) as code → text. */
function parseCMap(text: string): CMap {
  const map: CMap = new Map();
  const utf16 = (hex: string) => {
    const clean = hex.replace(/\s+/g, "");
    let out = "";
    for (let i = 0; i + 3 < clean.length; i += 4) out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    return out;
  };
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const e of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(e[1], 16), utf16(e[2]));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const e of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\[[^\]]*\]|<[0-9A-Fa-f]+>)/g)) {
      const lo = parseInt(e[1], 16);
      const hi = parseInt(e[2], 16);
      if (e[3].startsWith("[")) {
        // An empty entry (`<>`) is a glyph the writer gave no text (pdfkit does so for a few substituted glyphs): it reads as nothing, not as unknown.
        // A ligature maps to several code units written with a space inside one entry (`<0066 006c>` = "fl"): whitespace is part of the entry.
        const items = [...e[3].matchAll(/<([0-9A-Fa-f\s]*)>/g)].map((x) => utf16(x[1]));
        for (let c = lo; c <= hi && c - lo < items.length; c++) map.set(c, items[c - lo]);
      } else {
        const base = parseInt(e[3].slice(1, -1), 16);
        for (let c = lo; c <= hi; c++) map.set(c, String.fromCharCode(base + c - lo));
      }
    }
  }
  return map;
}

/** Font resource name → ToUnicode CMap, for every embedded (Type0) font of the PDF. */
function embeddedFonts(pdf: Buffer): Map<string, CMap> {
  const objects = pdfObjects(pdf);
  const out = new Map<string, CMap>();
  for (const { dict } of objects.values()) {
    const fontDict = /\/Font\s*<<([\s\S]*?)>>/.exec(dict);
    if (!fontDict) continue;
    for (const ref of fontDict[1].matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+0\s+R/g)) {
      const font = objects.get(Number(ref[2]));
      const toUnicode = font && /\/Subtype\s*\/Type0/.test(font.dict) ? /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(font.dict) : null;
      const cmap = toUnicode ? objects.get(Number(toUnicode[1]))?.stream : null;
      if (cmap) out.set(ref[1], parseCMap(cmap));
    }
  }
  return out;
}

/** Every text line drawn in the PDF, in stream order. */
export function pdfTextLines(pdf: Buffer): string[] {
  const raw = pdf.toString("latin1");
  const fonts = embeddedFonts(pdf);
  const lines: string[] = [];
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    const bytes = pdf.subarray(start, end);
    let content: string;
    try {
      content = inflateSync(bytes).toString("latin1");
    } catch {
      content = bytes.toString("latin1");
    }
    if (/begincmap/.test(content)) continue;
    lines.push(...showText(content, fonts, { font: null }));
  }
  return lines;
}

/** All shown text joined with newlines. */
export function pdfText(pdf: Buffer): string {
  return pdfTextLines(pdf).join("\n");
}

/** The size of every page of the PDF in points, in page order (`/MediaBox [0 0 w h]`), rounded to two decimals. */
export function pdfPageSizes(pdf: Buffer): Array<{ width: number; height: number }> {
  const raw = pdf.toString("latin1");
  return [...raw.matchAll(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/g)].map((m) => ({
    width: Math.round((Number(m[3]) - Number(m[1])) * 100) / 100,
    height: Math.round((Number(m[4]) - Number(m[2])) * 100) / 100,
  }));
}

/** A4 and A5 in points as the renderer writes them. */
export const PAGE_A4 = { width: 595.28, height: 841.89 } as const;
export const PAGE_A5 = { width: 419.53, height: 595.28 } as const;

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** `m` applied after `n` in PDF order (the result maps a point through `n` first, then `m`... as `cm` concatenates: new = m x current). */
function multiply(m: Matrix, current: Matrix): Matrix {
  return [
    m[0] * current[0] + m[1] * current[2],
    m[0] * current[1] + m[1] * current[3],
    m[2] * current[0] + m[3] * current[2],
    m[2] * current[1] + m[3] * current[3],
    m[4] * current[0] + m[5] * current[2] + current[4],
    m[4] * current[1] + m[5] * current[3] + current[5],
  ];
}

export interface PdfTextPosition {
  /** 1-based page number (the order of the content streams that draw text). */
  page: number;
  text: string;
  x: number;
  /** Distance of the text's baseline from the TOP edge of the page, in points. */
  yFromTop: number;
}

/**
 * Where every text run of the PDF is drawn (the baseline origin of each `BT ... ET` block), with the transformation matrix the renderer builds from nested
 * `q`/`Q` and `cm` operators followed. Enough to assert that nothing is printed inside a margin; not a general PDF interpreter (no clipping, no text state).
 */
export function pdfTextPositions(pdf: Buffer): PdfTextPosition[] {
  const sizes = pdfPageSizes(pdf);
  const raw = pdf.toString("latin1");
  const fonts = embeddedFonts(pdf);
  const out: PdfTextPosition[] = [];
  let page = 0;
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    const bytes = pdf.subarray(start, end);
    let content: string;
    try {
      content = inflateSync(bytes).toString("latin1");
    } catch {
      continue;
    }
    if (!/\bBT\b/.test(content)) continue;
    page += 1;
    const height = sizes[page - 1]?.height ?? sizes[0]?.height ?? 0;
    const state: FontState = { font: null };
    const stack: Matrix[] = [];
    let ctm: Matrix = IDENTITY;
    let tm: Matrix = IDENTITY;
    let blockText = "";
    let inText = false;
    for (const line of content.split("\n")) {
      const t = line.trim();
      if (t === "q") stack.push(ctm);
      else if (t === "Q") ctm = stack.pop() ?? ctm;
      else if (t.endsWith(" cm")) {
        const n = t.slice(0, -3).trim().split(/\s+/).map(Number);
        if (n.length === 6) ctm = multiply(n as Matrix, ctm);
      } else if (t === "BT") {
        inText = true;
        tm = IDENTITY;
        blockText = "";
      } else if (inText && t.endsWith(" Tm")) {
        const n = t.slice(0, -3).trim().split(/\s+/).map(Number);
        if (n.length === 6) tm = n as Matrix;
      } else if (t.endsWith(" Tf")) {
        showText(t, fonts, state);
      } else if (inText && (t.endsWith(" TJ") || t.endsWith(" Tj"))) {
        blockText += showText(t, fonts, state).join("");
      } else if (t === "ET") {
        inText = false;
        const device = multiply(tm, ctm);
        if (blockText.trim() !== "") out.push({ page, text: blockText, x: Math.round(device[4] * 100) / 100, yFromTop: Math.round((height - device[5]) * 100) / 100 });
      }
    }
  }
  return out;
}

export interface PdfImagePlacement {
  /** 1-based page number (the order of the page content streams). */
  page: number;
  /** The XObject resource name (`I1`). */
  name: string;
  /** The drawn size in points (the image's unit square through the current matrix). */
  width: number;
  height: number;
  x: number;
  /** Distance of the image's top edge from the top of the page, in points. */
  yFromTop: number;
}

/**
 * Where every image XObject is drawn (`/In Do`) and at what size, following `q`/`Q` and `cm` as {@link pdfTextPositions} does. Pages are the content
 * streams that draw text, in order (as in {@link pdfTextPositions}). CLQ-33: the logo box and the signature image.
 */
export function pdfImagePlacements(pdf: Buffer): PdfImagePlacement[] {
  const sizes = pdfPageSizes(pdf);
  const raw = pdf.toString("latin1");
  const out: PdfImagePlacement[] = [];
  let page = 0;
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) continue;
    let content: string;
    try {
      content = inflateSync(pdf.subarray(start, end)).toString("latin1");
    } catch {
      continue;
    }
    // A page stream always draws text (the footer); an image's own stream (binary) must not count as a page.
    if (!/\bBT\b/.test(content) || /begincmap/.test(content)) continue;
    page += 1;
    const height = sizes[page - 1]?.height ?? sizes[0]?.height ?? 0;
    const stack: Matrix[] = [];
    let ctm: Matrix = IDENTITY;
    for (const line of content.split("\n")) {
      const t = line.trim();
      if (t === "q") stack.push(ctm);
      else if (t === "Q") ctm = stack.pop() ?? ctm;
      else if (t.endsWith(" cm")) {
        const n = t.slice(0, -3).trim().split(/\s+/).map(Number);
        if (n.length === 6) ctm = multiply(n as Matrix, ctm);
      } else {
        const d = /^\/([A-Za-z0-9_.+-]+)\s+Do$/.exec(t);
        if (d) {
          const w = Math.abs(ctm[0]);
          const h = Math.abs(ctm[3]);
          const top = ctm[3] < 0 ? ctm[5] : ctm[5] + h;
          out.push({ page, name: d[1], width: Math.round(w * 100) / 100, height: Math.round(h * 100) / 100, x: Math.round(ctm[4] * 100) / 100, yFromTop: Math.round((height - top) * 100) / 100 });
        }
      }
    }
  }
  return out;
}

/** The document information a PDF carries (`/Info`: title, creation and modification date as the writer printed them), for metadata assertions. */
export function pdfInfo(pdf: Buffer): { title: string | null; creationDate: string | null; modDate: string | null } {
  const raw = pdf.toString("latin1");
  const ref = (key: string): string | null => {
    const r = new RegExp(`/${key} (\\d+) 0 R`).exec(raw);
    if (!r) return null;
    const obj = new RegExp(`\\n${r[1]} 0 obj\\n\\(([^\\n]*)\\)\\nendobj`).exec(raw);
    return obj ? decodeLiteral(obj[1]) : null;
  };
  return { title: ref("Title"), creationDate: ref("CreationDate"), modDate: ref("ModificationDate") };
}

/** One TrueType table directory entry: offset and length in the font program. */
function sfntTables(font: Buffer): Map<string, { offset: number; length: number }> {
  const tables = new Map<string, { offset: number; length: number }>();
  const count = font.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const at = 12 + 16 * i;
    tables.set(font.toString("latin1", at, at + 4), { offset: font.readUInt32BE(at + 8), length: font.readUInt32BE(at + 12) });
  }
  return tables;
}

/**
 * Why glyph `gid` of a TrueType font program draws nothing, or null when it has an outline: an empty or out-of-range `glyf` entry, no contours, an
 * empty or out-of-font bounding box, or (simple glyphs) contour end points that do not fit the entry. A composite glyph (negative contour count) is
 * checked by its entry and bounding box only, not by its components.
 */
function glyphOutlineProblem(font: Buffer, gid: number): string | null {
  const t = sfntTables(font);
  const head = t.get("head");
  const loca = t.get("loca");
  const glyf = t.get("glyf");
  const maxp = t.get("maxp");
  if (!head || !loca || !glyf || !maxp) return "font program has no head/loca/glyf/maxp table";
  const numGlyphs = font.readUInt16BE(maxp.offset + 4);
  if (gid >= numGlyphs) return `glyph ${gid} is beyond numGlyphs ${numGlyphs}`;
  const longLoca = font.readInt16BE(head.offset + 50) === 1;
  const locaAt = (i: number) => (longLoca ? font.readUInt32BE(loca.offset + 4 * i) : font.readUInt16BE(loca.offset + 2 * i) * 2);
  if ((gid + 2) * (longLoca ? 4 : 2) > loca.length) return `glyph ${gid} is beyond the loca table`;
  const start = locaAt(gid);
  const end = locaAt(gid + 1);
  if (end - start < 10) return `glyph ${gid} has an empty glyf entry (${end - start} bytes)`;
  if (end > glyf.length) return `glyph ${gid} lies outside the glyf table`;
  const at = glyf.offset + start;
  const contours = font.readInt16BE(at);
  const [xMin, yMin, xMax, yMax] = [2, 4, 6, 8].map((o) => font.readInt16BE(at + o));
  const unitsPerEm = font.readUInt16BE(head.offset + 18);
  if (contours === 0) return `glyph ${gid} has no contours`;
  if (!(xMin < xMax && yMin < yMax)) return `glyph ${gid} has an empty bounding box`;
  if (Math.max(Math.abs(xMin), Math.abs(xMax), Math.abs(yMin), Math.abs(yMax)) > 4 * unitsPerEm) return `glyph ${gid} has an out-of-font bounding box`;
  if (contours > 0) {
    let last = -1;
    for (let c = 0; c < contours; c++) {
      if (at + 10 + 2 * c + 2 > glyf.offset + end) return `glyph ${gid}: contour table overruns the entry`;
      const endPt = font.readUInt16BE(at + 10 + 2 * c);
      if (endPt <= last) return `glyph ${gid}: contour end points are not increasing`;
      last = endPt;
    }
  }
  return null;
}

/**
 * CLQ-26: every character the PDF shows in an EMBEDDED TrueType font (a Type0 / CIDFontType2 font with a `/FontFile2` program), and whether the
 * embedded program has an outline for it. Text extraction alone cannot see a blank PDF: the receipt's text layer (ToUnicode) was correct while the
 * subset font pdfkit wrote from a WOFF2 file had no outlines, so every character was invisible. One entry per (font, character) that draws nothing;
 * an empty list means every non-space character of every embedded font has a real outline. Fonts are subset with identity CID-to-GID (pdfkit's).
 */
export function pdfInvisibleGlyphs(pdf: Buffer): string[] {
  const objects = pdfObjects(pdf);
  const problems: string[] = [];
  let embedded = 0;
  for (const [id, { dict }] of objects) {
    if (!/\/Subtype\s*\/Type0/.test(dict)) continue;
    const toUnicode = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(dict);
    const descendant = /\/DescendantFonts\s*\[\s*(\d+)\s+0\s+R/.exec(dict);
    const cid = descendant ? objects.get(Number(descendant[1])) : undefined;
    const descriptorRef = cid ? /\/FontDescriptor\s+(\d+)\s+0\s+R/.exec(cid.dict) : null;
    const descriptor = descriptorRef ? objects.get(Number(descriptorRef[1])) : undefined;
    const fileRef = descriptor ? /\/FontFile2\s+(\d+)\s+0\s+R/.exec(descriptor.dict) : null;
    const cmapText = toUnicode ? objects.get(Number(toUnicode[1]))?.stream : null;
    const programText = fileRef ? objects.get(Number(fileRef[1]))?.stream : null;
    const program = programText ? Buffer.from(programText, "latin1") : null;
    const name = /\/BaseFont\s*\/([^\s/>]+)/.exec(dict)?.[1] ?? `font ${id}`;
    if (!cmapText || !program) {
      problems.push(`${name}: no ToUnicode map or no embedded TrueType program`);
      continue;
    }
    embedded += 1;
    for (const [code, text] of parseCMap(cmapText)) {
      if (text.trim() === "") continue;
      const why = glyphOutlineProblem(program, code);
      if (why) problems.push(`${name} "${text}": ${why}`);
    }
  }
  if (embedded === 0) problems.push("no embedded TrueType font in the PDF");
  return problems;
}
