/**
 * V2-14 F-7: scripts/ci/semgrep-vendor-check.mjs. The committed snapshot is intact; a changed rule, a changed header hash,
 * a missing header, a missing pack and an extra file each fail.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkVendorDir, VENDORED_PACKS } from "../../scripts/ci/semgrep-vendor-check.mjs";

const VENDOR = path.resolve(__dirname, "../../semgrep/vendor");

function copy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "semgrep-vendor-"));
  for (const f of fs.readdirSync(VENDOR)) fs.copyFileSync(path.join(VENDOR, f), path.join(dir, f));
  return dir;
}

describe("semgrep-vendor-check", () => {
  it("the committed snapshot is intact (every pack CI scans with)", () => {
    expect(checkVendorDir(VENDOR)).toEqual([]);
    expect(VENDORED_PACKS).toEqual(["nextjs", "owasp-top-ten", "react", "typescript"]);
  });

  it("a hand edit of a rule fails", () => {
    const dir = copy();
    const file = path.join(dir, "typescript.yml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("severity: ERROR", "severity: INFO"));
    expect(checkVendorDir(dir).join("\n")).toMatch(/typescript: sha256 .* does not match/);
  });

  it("a missing header, a missing pack and an unexpected file fail", () => {
    const dir = copy();
    const react = path.join(dir, "react.yml");
    fs.writeFileSync(react, fs.readFileSync(react, "utf8").split("\n").slice(4).join("\n"));
    fs.rmSync(path.join(dir, "nextjs.yml"));
    fs.writeFileSync(path.join(dir, "extra.yml"), "rules: []\n");
    const problems = checkVendorDir(dir).join("\n");
    expect(problems).toContain("react: header line 1");
    expect(problems).toContain("missing nextjs.yml");
    expect(problems).toContain("unexpected file extra.yml");
  });
});
