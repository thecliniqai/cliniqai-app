#!/usr/bin/env node
/**
 * M5 palette codemod (V2-11 plan 11-06, D-17; DESIGN_SYSTEM §2.3, §3.2, §10; FRONTEND_MIGRATION_PLAN M5).
 *
 * Rewrites every class token the UI policy reports as `raw-palette` (Tailwind default palette, `black`/`white`, and
 * the approved raw layer used directly) and as `px-font` (`text-[11px]`) to the semantic token utilities of
 * `app/globals.css`, so the palette reset (`--color-*: initial`) can turn on. Variants (`hover:`, `md:`,
 * `group-hover:` …), the opacity modifier (`/50`) and the important marker are kept. Class text is read with the
 * TypeScript parser (string and template-literal text only; comments, imports and identifiers are never touched),
 * the same reader as scripts/ci/ui-policy/source.mjs. Idempotent: a second run changes nothing.
 *
 * Unmapped hits FAIL the script (exit 1) and are listed: the table below is the reviewed surface, never a fallback.
 *
 * ── Mapping table (reviewed against DESIGN_SYSTEM §2.3 and the semantic layer of app/globals.css) ─────────────────
 * Hue families (Tailwind hue -> semantic family):
 *   neutral  slate, gray, zinc, neutral, stone       -> canvas/surface/fg/border tokens
 *   success  emerald, green, teal, lime              -> success-*      (feedback: paid, done, valid)
 *   warning  amber, yellow, orange                   -> warning-*      (attention, pending)
 *   danger   red, rose, pink                         -> danger-*       (errors, destructive)
 *   accent   blue, indigo                            -> accent-*       (CliniQ Blue: primary, selection)
 *   info     sky, cyan                               -> info-*         (neutral information)
 *   accent2  purple, violet, fuchsia                 -> accent-2-*     (the approved secondary accent, categorical)
 * Property groups: bg = bg/from/via/to; text = text/placeholder/decoration/caret/fill/stroke;
 *   border = border(-x|-y|-t|-r|-b|-l|-s|-e)/divide; ring = ring/ring-offset/outline; shadow = shadow (colour).
 * Shades (s) per group; an object value picks by the class's state variant (hover/focus/active), else `default`:
 *   neutral bg     50 surface-soft (hover: hover) · 100 surface-muted · 200 border · 300 border-strong ·
 *                  400 fg-disabled · 500 fg-icon · 600 fg-secondary · 700 fg-secondary (hover: fg/90) ·
 *                  800 fg (hover: fg/90) · 900, 950 fg
 *   neutral text   50, 100, 200 fg-on-accent · 300 fg-disabled · 400 fg-subtle · 500 fg-muted · 600, 700 fg-secondary ·
 *                  800, 900, 950 fg
 *   neutral border 50, 100 border-subtle · 200 border · 300 border-strong · 400..950 border-control
 *   neutral ring   50..200 border · 300 border-strong · 400..950 border-control
 *   status bg      (success|warning|danger|info) 50..300 <f>-bg · 400..950 <f>-solid (700 hover: <f>-solid/90)
 *   status text    50..200 fg-on-accent · 300..950 <f>-fg
 *   status border  50..300 <f>-border/30 · 400..950 <f>-border        (ring: the same)
 *   accent bg      50 accent-tint · 100 accent-subtle · 200, 300 accent-border · 400..600 accent ·
 *                  700 accent-hover · 800..950 accent-pressed
 *   accent text    50..200 fg-on-accent · 300..950 accent-fg (hover: accent-hover)
 *   accent border  50..300 accent-border · 400..950 accent           (ring: ring, the focus indicator)
 *   accent2 bg     50..300 accent-2-bg · 400..950 accent-2            text 300..950 accent-2-fg
 *   accent2 border 50..300 accent-2/30 · 400..950 accent-2
 *   white          bg surface · text fg-on-accent · border surface · ring/ring-offset ring-halo
 *   black          bg scrim (opacity dropped: the scrim carries its own) · text fg · border fg
 *   approved raw   focus -> ring (ring/outline) · focus-halo -> ring-glow
 *   shadow colour  any palette colour -> fg (the shadows' Midnight base)
 * Type scale (px-font, DESIGN_SYSTEM §3.2 "no 9/10/11 px text"; the approved caption is the minimum):
 *   text-[9px] text-[10px] text-[11px] -> text-caption · text-[12px] -> text-label · text-[13px] -> text-body-sm ·
 *   text-[14px] -> text-body-md · text-[15px] -> text-body-lg · text-[16px] -> text-title-2 (other sizes: unmapped)
 * ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 *
 * Usage: node scripts/ui/palette-codemod.mjs [--dir <path>] [--root <dir>] [--dry-run] [--report <file>]
 *   --dir      limit to tracked files under this path (the tracer: components/settings/developer)
 *   --root     walk a directory instead of `git ls-files` (fixtures)
 *   --dry-run  change nothing; exit 1 when a change would be made
 * Exit 0 = done, 1 = unmapped hits (or --dry-run found changes), 2 = usage error.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCOPE = /^(app|components|features|lib)\/.*\.(ts|tsx|js|jsx|mjs)$/;

export const FAMILY = {
  slate: "neutral", gray: "neutral", zinc: "neutral", neutral: "neutral", stone: "neutral",
  emerald: "success", green: "success", teal: "success", lime: "success",
  amber: "warning", yellow: "warning", orange: "warning",
  red: "danger", rose: "danger", pink: "danger",
  blue: "accent", indigo: "accent",
  sky: "info", cyan: "info",
  purple: "accent2", violet: "accent2", fuchsia: "accent2",
};
const GROUP = {
  bg: "bg", from: "bg", via: "bg", to: "bg",
  text: "text", placeholder: "text", decoration: "text", caret: "text", fill: "text", stroke: "text",
  border: "border", "border-x": "border", "border-y": "border", "border-t": "border", "border-r": "border",
  "border-b": "border", "border-l": "border", "border-s": "border", "border-e": "border", divide: "border",
  ring: "ring", "ring-offset": "ring", outline: "ring", shadow: "shadow",
};
const SHADES = ["50", "100", "200", "300", "400", "500", "600", "700", "800", "900", "950"];
const span = (from, to, value) => Object.fromEntries(SHADES.slice(SHADES.indexOf(from), SHADES.indexOf(to) + 1).map((s) => [s, value]));
const status = (f) => ({
  bg: { ...span("50", "300", `${f}-bg`), ...span("400", "950", `${f}-solid`), 700: { default: `${f}-solid`, hover: `${f}-solid/90` } },
  text: { ...span("50", "200", "fg-on-accent"), ...span("300", "950", `${f}-fg`) },
  border: { ...span("50", "300", `${f}-border/30`), ...span("400", "950", `${f}-border`) },
  ring: { ...span("50", "300", `${f}-border/30`), ...span("400", "950", `${f}-border`) },
});

/** TABLE[family][group][shade] -> semantic name, or { default, hover?, focus?, active? }. */
export const TABLE = {
  neutral: {
    bg: {
      50: { default: "surface-soft", hover: "hover" }, 100: "surface-muted", 200: "border", 300: "border-strong",
      400: "fg-disabled", 500: "fg-icon", 600: "fg-secondary", 700: { default: "fg-secondary", hover: "fg/90" },
      800: { default: "fg", hover: "fg/90" }, 900: "fg", 950: "fg",
    },
    text: {
      ...span("50", "200", "fg-on-accent"), 300: "fg-disabled", 400: "fg-subtle", 500: "fg-muted",
      600: "fg-secondary", 700: "fg-secondary", ...span("800", "950", "fg"),
    },
    border: { 50: "border-subtle", 100: "border-subtle", 200: "border", 300: "border-strong", ...span("400", "950", "border-control") },
    ring: { ...span("50", "200", "border"), 300: "border-strong", ...span("400", "950", "border-control") },
  },
  success: status("success"),
  warning: status("warning"),
  danger: status("danger"),
  info: status("info"),
  accent: {
    bg: {
      50: { default: "accent-tint", hover: "accent-subtle" }, 100: "accent-subtle", 200: "accent-border", 300: "accent-border",
      ...span("400", "600", "accent"), 700: "accent-hover", ...span("800", "950", "accent-pressed"),
    },
    text: { ...span("50", "200", "fg-on-accent"), ...span("300", "950", { default: "accent-fg", hover: "accent-hover" }) },
    border: { ...span("50", "300", "accent-border"), ...span("400", "950", "accent") },
    ring: span("50", "950", "ring"),
  },
  accent2: {
    bg: { ...span("50", "300", "accent-2-bg"), ...span("400", "950", "accent-2") },
    text: { ...span("50", "200", "fg-on-accent"), ...span("300", "950", "accent-2-fg") },
    border: { ...span("50", "300", "accent-2/30"), ...span("400", "950", "accent-2") },
    ring: { ...span("50", "300", "accent-2/30"), ...span("400", "950", "accent-2") },
  },
};
/** Colours without a shade. `dropOpacity`: the token carries its own alpha. */
export const NAMED = {
  white: { bg: "surface", text: "fg-on-accent", border: "surface", ring: "ring-halo" },
  black: { bg: { name: "scrim", dropOpacity: true }, text: "fg", border: "fg" },
  focus: { ring: "ring", border: "ring", text: "ring" },
  "focus-halo": { ring: "ring-glow", bg: "ring-glow" },
};
export const PX_FONT = {
  "9px": "caption", "10px": "caption", "11px": "caption", "12px": "label", "13px": "body-sm", "14px": "body-md",
  "15px": "body-lg", "16px": "title-2",
};

const PROPS = Object.keys(GROUP).sort((a, b) => b.length - a.length).join("|");
const HUES = Object.keys(FAMILY).join("|");
const COLOR_RE = new RegExp(
  String.raw`^(!?)(${PROPS})-(?:(${HUES})-(50|[1-9]00|950)|(white|black|focus-halo|focus))(\/(?:\d+|\[[^\]\s]+\]))?(!?)$`,
);
const RAW_LEFTOVER = new RegExp(
  String.raw`^!?(${PROPS})-((mineral|primary|brass)-\d+|teal-550|(success|warning|danger|info)-(50|600))(\/\S*)?!?$`,
);
const PX_RE = /^(!?)text-\[(\d+(?:\.\d+)?(?:px|rem|em))\](!?)$/;
const STATES = ["hover", "focus", "active"];

/** Splits `md:hover:bg-x` into its variant prefix and utility (brackets respected). */
function splitVariants(token) {
  let depth = 0;
  let cut = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    else if (ch === ":" && depth === 0) cut = i + 1;
  }
  return [token.slice(0, cut), token.slice(cut)];
}

function pick(value, variants) {
  if (typeof value === "string" || value === undefined) return value;
  if (value.name) return value;
  const parts = variants.split(":").filter(Boolean);
  for (const s of STATES) if (parts.some((p) => p.replace(/^(group-|peer-)/, "").startsWith(s)) && value[s]) return value[s];
  return value.default;
}

/** Returns the rewritten token, `null` when the token is not a palette/px-font class, or `{ unmapped }`. */
export function mapToken(token) {
  const [variants, utility] = splitVariants(token);
  const px = PX_RE.exec(utility);
  if (px) {
    const scale = PX_FONT[px[2]];
    return scale ? `${variants}${px[1]}text-${scale}${px[3]}` : { unmapped: token };
  }
  const m = COLOR_RE.exec(utility);
  if (!m) return RAW_LEFTOVER.test(utility) ? { unmapped: token } : null;
  const [, bang1, prop, hue, shade, named, opacity = "", bang2] = m;
  const group = GROUP[prop];
  let target;
  if (named) target = pick(NAMED[named]?.[group === "shadow" ? "text" : group], variants);
  else if (group === "shadow") target = "fg";
  else target = pick(TABLE[FAMILY[hue]]?.[group]?.[shade], variants);
  if (target === undefined) return { unmapped: token };
  let name = typeof target === "string" ? target : target.name;
  let suffix = typeof target === "object" && target.dropOpacity ? "" : opacity;
  if (suffix && name.includes("/")) suffix = ""; // a table opacity (a light status border) wins over the class's own
  return `${variants}${bang1}${prop}-${name}${suffix}${bang2}`;
}

function listFiles(root, useGit) {
  if (useGit) {
    return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean);
  }
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(relative(root, full).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

/** Rewrites one file's text; returns { text, changes: [{ line, from, to }], unmapped: [{ line, token }] }. */
export function rewrite(file, text) {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const edits = [];
  const changes = [];
  const unmapped = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExternalModuleReference(node)) return;
    const isText =
      ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
    if (isText) {
      const start = node.getStart(sf) + 1;
      const end = node.getEnd() - (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? 2 : 1);
      const raw = text.slice(start, end);
      for (const m of raw.matchAll(/[^\s"'`]+/g)) {
        const r = mapToken(m[0]);
        if (r === null) continue;
        const line = sf.getLineAndCharacterOfPosition(start + m.index).line + 1;
        if (typeof r === "object") unmapped.push({ line, token: m[0] });
        else if (r !== m[0]) {
          edits.push({ pos: start + m.index, len: m[0].length, to: r });
          changes.push({ line, from: m[0], to: r });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  let out = text;
  for (const e of edits.sort((a, b) => b.pos - a.pos)) out = out.slice(0, e.pos) + e.to + out.slice(e.pos + e.len);
  return { text: out, changes, unmapped };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  if (!v || v.startsWith("--")) {
    console.error(`palette-codemod: ${name} needs a value`);
    process.exit(2);
  }
  return v;
}

function main() {
  const rootArg = arg("--root");
  const root = rootArg ? resolve(rootArg) : REPO;
  const dir = arg("--dir")?.replace(/\/$/, "");
  const reportFile = arg("--report");
  const dryRun = process.argv.includes("--dry-run");
  const files = listFiles(root, !rootArg).filter((f) => SCOPE.test(f) && (!dir || f === dir || f.startsWith(`${dir}/`)));
  const report = { generatedBy: "scripts/ui/palette-codemod.mjs", files: {}, totals: { files: 0, changes: 0, unmapped: 0 }, byMapping: {} };
  for (const file of files) {
    const full = join(root, file);
    if (!existsSync(full)) continue;
    const before = readFileSync(full, "utf8");
    const { text, changes, unmapped } = rewrite(file, before);
    if (!changes.length && !unmapped.length) continue;
    report.files[file] = { changes: changes.length, unmapped };
    report.totals.changes += changes.length;
    report.totals.unmapped += unmapped.length;
    if (changes.length) report.totals.files++;
    for (const c of changes) {
      const key = `${splitVariants(c.from)[1]} -> ${splitVariants(c.to)[1]}`;
      report.byMapping[key] = (report.byMapping[key] ?? 0) + 1;
    }
    for (const u of unmapped) console.error(`UNMAPPED ${file}:${u.line} ${u.token}`);
    if (!dryRun && text !== before) writeFileSync(full, text);
  }
  if (reportFile) {
    mkdirSync(dirname(resolve(reportFile)), { recursive: true });
    writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  }
  const verb = dryRun ? "would change" : "changed";
  console.log(`palette-codemod: ${verb} ${report.totals.changes} class(es) in ${report.totals.files} file(s); ${report.totals.unmapped} unmapped`);
  if (report.totals.unmapped) return 1;
  if (dryRun && report.totals.changes) return 1;
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
