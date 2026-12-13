/**
 * Readiness check `security-txt` (V2-15 15-01, D-9; roadmap §17.1 "Security contact published"): public/.well-known/
 * security.txt names a real contact and a future expiry. It FAILS while any `REPLACE-ME` placeholder remains (PO action 11
 * fills it); the same file is what production serves.
 */
import fs from "node:fs";
import path from "node:path";
import { fail, pass } from "./lib.mjs";

export function securityTxtProblems(fullText, now = new Date()) {
  const problems = [];
  // Field lines only: a comment may explain the placeholder rule without failing the check.
  const text = fullText.split(/\r?\n/).filter((l) => !l.trimStart().startsWith("#")).join("\n");
  if (/REPLACE-ME/i.test(text)) problems.push("contains a REPLACE-ME placeholder (PO action 11: security contact and domain)");
  const contact = /^Contact:\s*(\S+)/m.exec(text)?.[1];
  if (!contact) problems.push("no Contact: line");
  const expires = /^Expires:\s*(\S+)/m.exec(text)?.[1];
  const at = expires ? Date.parse(expires) : NaN;
  if (!Number.isFinite(at)) problems.push("no valid Expires: line");
  else if (at <= now.getTime()) problems.push("Expires: is in the past");
  else if (at - now.getTime() > 366 * 24 * 3600 * 1000) problems.push("Expires: is more than a year ahead (RFC 9116 recommends less)");
  return problems;
}

function evaluate(ctx) {
  const file = path.join(ctx.root, "public/.well-known/security.txt");
  if (!fs.existsSync(file)) return fail("public/.well-known/security.txt is missing");
  const problems = securityTxtProblems(fs.readFileSync(file, "utf8"), ctx.now);
  return problems.length ? fail(problems.join("; ")) : pass("contact and expiry set");
}

const check = {
  id: "security-txt",
  title: "security.txt names a real security contact (no placeholder)",
  proves: ["incident (security contact published)"],
  local: async (ctx) => evaluate(ctx),
  pasted: (ctx) => evaluate(ctx),
};

export default check;
