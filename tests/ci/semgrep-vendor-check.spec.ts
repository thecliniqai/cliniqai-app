/**
 * V2-14 F-7: scripts/ci/semgrep-vendor-check.mjs. The committed snapshot is intact; a changed rule, a changed header hash,
 * a missing header, a missing pack and an extra file each fail.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { checkVendorDir, EXPECTED_SHA256, VENDORED_PACKS } from "../../scripts/ci/semgrep-vendor-check.mjs";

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

  // ADV-05: the header hash is self-attesting; the pinned hash in the script is a second, separate change.
  it("a rule edit with a rewritten header hash still fails on the hash pinned in the script", () => {
    const dir = copy();
    const file = path.join(dir, "typescript.yml");
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const body = lines.slice(4).join("\n").replace("severity: ERROR", "severity: INFO");
    const hash = createHash("sha256").update(body, "utf8").digest("hex");
    lines[2] = `# sha256 of the registry bytes below this 4-line header: ${hash}`;
    fs.writeFileSync(file, [...lines.slice(0, 4), body].join("\n"));
    const problems = checkVendorDir(dir);
    expect(problems.join("\n")).not.toContain("does not match the header");
    expect(problems).toEqual([
      `typescript: sha256 ${hash} does not match the pinned hash in scripts/ci/semgrep-vendor-check.mjs (${EXPECTED_SHA256.typescript})`,
    ]);
  });

  it("a pin without a vendored file and a vendored file without a pin both fail", () => {
    const dir = copy();
    const problems = checkVendorDir(dir, { ...EXPECTED_SHA256, extra: "0".repeat(64), react: undefined }).join("\n");
    expect(problems).toContain("missing extra.yml (pinned in scripts/ci/semgrep-vendor-check.mjs)");
    expect(problems).toContain("react: no pinned sha256");
    const { nextjs: _omitted, ...withoutNext } = EXPECTED_SHA256;
    void _omitted;
    expect(checkVendorDir(dir, withoutNext)).toEqual(["unexpected file nextjs.yml (no pinned sha256)"]);
  });
});
