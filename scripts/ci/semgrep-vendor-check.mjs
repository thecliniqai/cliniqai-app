#!/usr/bin/env node
/**
 * V2-14 F-7 (14a review L8): the vendored Semgrep community packs (semgrep/vendor/*.yml) are the reviewed registry bytes.
 * Each file starts with a 4-line `#` header naming the source, the date and the sha256 of the bytes below it; this check
 * recomputes that hash and exits 1 on any mismatch, a missing header or an unexpected file, so a hand edit (or a refresh
 * without a new reviewed header) fails CI before the scan uses it. No network.
 *
 * V2-14 ADV-05: the header hash alone is self-attesting (whoever edits a rule can rewrite the header too). The expected
 * hash of each pack is therefore also pinned in {@link EXPECTED_SHA256} below, in this script: a rule change must touch
 * both the vendored file and this file, two visible changes in review, and the body must match both.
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
export const EXPECTED_SHA256 = {
  nextjs: "e0dfa70eb69d47fe9cb2be8a4fcd53e74cf7fe26fcbb1f06912b57a9c028e4e0",
  "owasp-top-ten": "db84daca6b4e14aac73db192bed82a093026feafb7f7c8b25c92c1354aeb072a",
  react: "ebc16f6f53cd125bda719a03375f713fe7b310e52b9a1c4ac0086c29b5104621",
  typescript: "745b13761f38588a36695be1da76b251369d4f6f61c22122a21e4386eae46b90",
};
export const VENDORED_PACKS = Object.keys(EXPECTED_SHA256);
const HEADER_LINES = 4;

/**
 * Problems with one vendored file's text (empty when it is intact); `pinned` is the expected body hash of this script.
 * @param {string} name
 * @param {string} text
 * @param {string | null | undefined} [pinned]
 */
export function vendoredFileProblems(name, text, pinned = EXPECTED_SHA256[name]) {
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
  if (!pinned) problems.push(`${name}: no pinned sha256 in scripts/ci/semgrep-vendor-check.mjs`);
  else if (actual !== pinned) problems.push(`${name}: sha256 ${actual} does not match the pinned hash in scripts/ci/semgrep-vendor-check.mjs (${pinned})`);
  return problems;
}

/**
 * @param {string} dir
 * @param {Record<string, string | undefined>} [pins] pack name → expected body sha256 (default: {@link EXPECTED_SHA256})
 */
export function checkVendorDir(dir, pins = EXPECTED_SHA256) {
  const problems = [];
  const packs = Object.keys(pins);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".yml")).sort();
  const expected = packs.map((p) => `${p}.yml`);
  for (const f of files) if (!expected.includes(f)) problems.push(`unexpected file ${f} (no pinned sha256)`);
  for (const p of packs) {
    const file = path.join(dir, `${p}.yml`);
    if (!fs.existsSync(file)) problems.push(`missing ${p}.yml (pinned in scripts/ci/semgrep-vendor-check.mjs)`);
    else problems.push(...vendoredFileProblems(p, fs.readFileSync(file, "utf8"), pins[p] ?? null));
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
