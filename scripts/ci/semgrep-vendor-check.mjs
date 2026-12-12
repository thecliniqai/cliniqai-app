#!/usr/bin/env node
/**
 * V2-14 F-7 (14a review L8): the vendored Semgrep community packs (semgrep/vendor/*.yml) are the reviewed registry bytes.
 * Each file starts with a 4-line `#` header naming the source, the date and the sha256 of the bytes below it; this check
 * recomputes that hash and exits 1 on any mismatch, a missing header or an unexpected file, so a hand edit (or a refresh
 * without a new reviewed header) fails CI before the scan uses it. No network.
 *
 * Usage: node scripts/ci/semgrep-vendor-check.mjs [dir]   (default semgrep/vendor)
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * p/secrets is not vendored: its rule file holds key-shaped example strings that the repository's gitleaks gate flags
 * (private-key, slack-webhook-url); a path allowlist for it is a PO decision (14-B4-NOTES). CI still reads it from the registry.
 */
export const VENDORED_PACKS = ["nextjs", "owasp-top-ten", "react", "typescript"];
const HEADER_LINES = 4;

/** Problems with one vendored file's text (empty when it is intact). */
export function vendoredFileProblems(name, text) {
  const lines = text.split("\n");
  const header = lines.slice(0, HEADER_LINES);
  const problems = [];
  if (!header[0]?.startsWith(`# Semgrep community pack p/${name}, vendored`) || !header[0].includes(`https://semgrep.dev/c/p/${name}`)) {
    problems.push(`${name}: header line 1 does not name p/${name} and its source`);
  }
  const declared = /^# sha256 of the registry bytes below this 4-line header: ([0-9a-f]{64})$/.exec(header[2] ?? "")?.[1];
  if (!declared) problems.push(`${name}: no sha256 header line`);
  const body = lines.slice(HEADER_LINES).join("\n");
  const actual = createHash("sha256").update(body, "utf8").digest("hex");
  if (declared && declared !== actual) problems.push(`${name}: sha256 ${actual} does not match the header (${declared})`);
  return problems;
}

export function checkVendorDir(dir) {
  const problems = [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".yml")).sort();
  const expected = VENDORED_PACKS.map((p) => `${p}.yml`);
  for (const f of files) if (!expected.includes(f)) problems.push(`unexpected file ${f}`);
  for (const p of VENDORED_PACKS) {
    const file = path.join(dir, `${p}.yml`);
    if (!fs.existsSync(file)) problems.push(`missing ${p}.yml`);
    else problems.push(...vendoredFileProblems(p, fs.readFileSync(file, "utf8")));
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = checkVendorDir(process.argv[2] ?? "semgrep/vendor");
  if (problems.length > 0) {
    for (const p of problems) console.error(`semgrep-vendor-check: ${p}`);
    process.exit(1);
  }
  console.log(`semgrep-vendor-check: ${VENDORED_PACKS.length} vendored packs intact`);
}
