#!/usr/bin/env node
/**
 * Restored privileges = source privileges (2026-12-25). Compares two outputs of ops/restore-drill/privileges.sql: the one
 * backup.sh put into the archive (`privileges.txt`, the source at the dump) and the one of the restored database. Any
 * difference fails, and every one is printed: `- ` a fact the source has and the restore lost, `+ ` one it gained.
 *
 * The source file comes from the archive, so it is only compared and printed (control characters removed), never run.
 *
 * Usage: node ops/restore-drill/compare-privileges.mjs --source <privileges.txt> --restored <file> [--out <result.json>]
 * Exit 0 = equal, 1 = different, or a file that cannot be a complete listing, 2 = usage or an unreadable file.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { compareSnapshots, parseSnapshot } from "../../scripts/drift/schema-snapshot.mjs";

/** A listing without one of these is empty or cut short: two of them would compare equal. */
const MUST_HOLD = [/^grant table public\./, /^grant function public\./, /^grant schema public: /, /^policy public\./, /^relation public\./, /^entry default /];

/** @param {string} source @param {string} restored */
export function comparePrivileges(source, restored) {
  const want = parseSnapshot(source);
  const have = parseSnapshot(restored);
  const problems = [];
  for (const [name, lines] of [["source", want], ["restored", have]]) {
    if (!MUST_HOLD.every((re) => lines.some((l) => re.test(l)))) problems.push(`the ${name} listing is empty or incomplete`);
  }
  const { missing, unexpected } = compareSnapshots(want, have);
  return { ok: problems.length + missing.length + unexpected.length === 0, problems, lost: missing, gained: unexpected, facts: want.length };
}

function main(argv) {
  const val = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  const [source, restored, out] = [val("--source"), val("--restored"), val("--out")];
  if (!source || !restored) {
    console.error("usage: compare-privileges.mjs --source <privileges.txt> --restored <file> [--out <result.json>]");
    return 2;
  }
  let r;
  try {
    r = comparePrivileges(readFileSync(source, "utf8"), readFileSync(restored, "utf8"));
  } catch {
    console.error("compare-privileges: a listing is unreadable");
    return 2;
  }
  if (out) writeFileSync(out, `${JSON.stringify({ ok: r.ok, facts: r.facts, lost: r.lost.length, gained: r.gained.length }, null, 2)}\n`);
  if (r.ok) {
    console.log(`compare-privileges: PASS facts=${r.facts} (restored = source)`);
    return 0;
  }
  const plain = (l) => l.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  console.error(`compare-privileges: FAIL lost=${r.lost.length} gained=${r.gained.length} of ${r.facts} facts`);
  for (const p of r.problems) console.error(`  ${p}`);
  for (const l of r.lost) console.error(`- ${plain(l)}`);
  for (const l of r.gained) console.error(`+ ${plain(l)}`);
  return 1;
}

if (process.argv[1]?.endsWith("compare-privileges.mjs")) process.exit(main(process.argv.slice(2)));
