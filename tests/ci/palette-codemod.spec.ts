/**
 * M5 palette codemod (V2-11 11-06, D-17; scripts/ui/palette-codemod.mjs). Proves the reviewed table rewrites raw
 * palette and px-font classes to semantic tokens with variants and opacity kept, leaves comments, imports and semantic
 * classes alone, is idempotent, and FAILS (exit 1, file:line listed) on a hit the table does not map.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, runChecker } from "./run-checker";
import { mapToken, rewrite } from "../../scripts/ui/palette-codemod.mjs";

const SCRIPT = path.join(ROOT, "scripts/ui/palette-codemod.mjs");

function fixture(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "palette-codemod-"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

describe("palette codemod", () => {
  it.each([
    ["text-gray-900", "text-fg"],
    ["bg-white", "bg-surface"],
    ["hover:bg-gray-50", "hover:bg-hover"],
    ["md:hover:text-gray-900", "md:hover:text-fg"],
    ["border-emerald-200", "border-success-border/30"],
    ["border-amber-200/80", "border-warning-border/30"],
    ["bg-rose-50/50", "bg-danger-bg/50"],
    ["focus:ring-blue-500", "focus:ring-ring"],
    ["bg-black/40", "bg-scrim"],
    ["!text-white", "!text-fg-on-accent"],
    ["focus-visible:outline-focus", "focus-visible:outline-ring"],
    ["bg-purple-50", "bg-accent-2-bg"],
    ["text-[10px]", "text-caption"],
    ["sm:text-[13px]", "sm:text-body-sm"],
  ])("%s -> %s", (from, to) => {
    expect(mapToken(from)).toBe(to);
  });

  it("leaves semantic, static and non-colour classes alone", () => {
    for (const t of ["text-fg-muted", "bg-transparent", "text-current", "border-border", "text-sm", "bg-success-bg/50"]) {
      expect(mapToken(t)).toBeNull();
    }
  });

  it("rewrites class text only (not comments or imports) and is idempotent", () => {
    const src = [
      'import x from "./bg-white";',
      "// text-gray-500 in a comment",
      'export const A = () => <p className="text-gray-500 hover:bg-gray-100">a</p>;',
      "export const B = `rounded ${x} text-rose-600`;",
      "",
    ].join("\n");
    const once = rewrite("components/a.tsx", src);
    expect(once.changes.map((c: { from: string; to: string }) => `${c.from}>${c.to}`)).toEqual([
      "text-gray-500>text-fg-muted",
      "hover:bg-gray-100>hover:bg-surface-muted",
      "text-rose-600>text-danger-fg",
    ]);
    expect(once.text).toContain('import x from "./bg-white";');
    expect(once.text).toContain("// text-gray-500 in a comment");
    expect(rewrite("components/a.tsx", once.text).changes).toEqual([]);
  });

  it("an unmapped hit fails the run with file:line and changes nothing in --dry-run", () => {
    const root = fixture({ "components/b.tsx": 'export const B = () => <p className="text-[19px] bg-mineral-50 text-gray-500">b</p>;\n' });
    const r = runChecker(process.execPath, [SCRIPT, "--root", root, "--dry-run"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("UNMAPPED components/b.tsx:1 text-[19px]");
    expect(r.stderr).toContain("UNMAPPED components/b.tsx:1 bg-mineral-50");
    expect(fs.readFileSync(path.join(root, "components/b.tsx"), "utf8")).toContain("text-gray-500");
  });

  it("a clean tree exits 0 after the rewrite", () => {
    const root = fixture({ "components/c.tsx": 'export const C = () => <p className="text-gray-500 border-gray-200">c</p>;\n' });
    expect(runChecker(process.execPath, [SCRIPT, "--root", root]).status).toBe(0);
    expect(fs.readFileSync(path.join(root, "components/c.tsx"), "utf8")).toContain('className="text-fg-muted border-border"');
    expect(runChecker(process.execPath, [SCRIPT, "--root", root, "--dry-run"]).status).toBe(0);
  });
});
