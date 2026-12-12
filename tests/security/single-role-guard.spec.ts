/**
 * CLQ-19 D12 guard (TypeScript side; the database side is the pgTAP catalogue scan in clq19_multi_role.test.sql).
 *
 * A member holds a SET of roles and every permission is the union over that set (D11). The database still derives one
 * `role` per membership (the highest), for display and audit only (D12). This spec reads every server and client source file
 * under app/, features/, lib/ and components/ and fails when code decides a permission from one role:
 *   1. `hasPerm(` / `assertPerm(` whose first argument is not a role SET (an expression ending in `roles`, or an array
 *      literal), e.g. `hasPerm(ctx.role, …)` or `hasPerm(role, …)`;
 *   2. `roleHasPerm(` (the per-role CASE) or `ROLE_PERMISSIONS[` outside the permission library and the role-audience tables;
 *   3. a single role compared with a role name: `x.role === "doctor"`, `role !== "owner"`, `"admin" === m.role`;
 *   4. `.includes(x.role)` / `.has(x.role)` (a single role tested against a list);
 *   5. `legacySingleRole(` anywhere (the CLQ-19 transition helper is gone; nothing may bring a single-role prop back);
 *   6. a PostgREST filter on the derived column (`.eq("role", …)`, `.in("role", …)`): filter on `roles` (`.overlaps`, `.contains`).
 * The contexts carry no single role at all (`ServiceContext.roles`, `ActiveMembership.roles`), so most of these would also be
 * compile errors; this spec covers the rest (database rows, props, literals).
 *
 * ALLOWED lists the few hits that are not a permission decision, each with its reason. There is no transition list any more:
 * the CLQ-19 integration moved every client component to `roles`.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const DIRS = ["app", "features", "lib", "components"];
const ROLE = "(?:owner|admin|doctor|nurse|receptionist)";

/** The permission library and the role-audience tables: they define the per-role rules the union is built from. */
const LIBRARY = new Set(["lib/permissions/index.ts", "lib/permissions/matrix.ts", "lib/nav/nav-for-role.ts", "features/today/schema.ts"]);

/** Hits that are not a permission decision about a member (file → the exact line text fragments allowed there). */
const ALLOWED: Record<string, { fragment: string; why: string }[]> = {
  "features/notifications/service.ts": [
    { fragment: 'role === "owner" || role === "admin"', why: "the per-role audience table inside notificationAudienceRoles, iterated over the whole set" },
    { fragment: 'role === "doctor" || role === "receptionist" || role === "nurse"', why: "the same audience table" },
  ],
  "app/(auth)/join/page.tsx": [{ fragment: 'typeof d.role === "string"', why: "shape check of the invitation preview (display)" }],
};

function sourceFiles(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(rel);
  }
  return out;
}

/** The first argument of each `name(` call in `line` (up to the first top-level comma or closing paren). */
function firstArgs(line: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`\\b${name}\\(`, "g");
  for (let m = re.exec(line); m; m = re.exec(line)) {
    let depth = 0;
    let arg = "";
    for (let i = m.index + m[0].length; i < line.length; i++) {
      const ch = line[i]!;
      if ((ch === "," || ch === ")") && depth === 0) break;
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      if (ch === ")" || ch === "]" || ch === "}") depth--;
      arg += ch;
    }
    out.push(arg.trim());
  }
  return out;
}

const SET_ARG = /(^|\.)roles$|^\[.*\]$|^\w*Roles$/;

export interface Hit {
  file: string;
  line: number;
  text: string;
  rule: string;
}

/** Every single-role decision in one source text (exported shape for the self-test below). */
export function scan(file: string, text: string): Hit[] {
  const hits: Hit[] = [];
  const lines = text.split("\n");
  lines.forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, "");
    if (/^\s*\*/.test(raw)) return; // comment body
    const push = (rule: string) => hits.push({ file, line: i + 1, text: raw.trim(), rule });
    for (const fn of ["hasPerm", "assertPerm"]) {
      for (const arg of firstArgs(line, fn)) if (!SET_ARG.test(arg)) push(`${fn} with a single role (${arg})`);
    }
    if (!LIBRARY.has(file) && /\broleHasPerm\(|\bROLE_PERMISSIONS\[/.test(line)) push("per-role permission outside the library");
    if (new RegExp(`\\brole\\??\\s*[!=]==?\\s*["']${ROLE}["']|["']${ROLE}["']\\s*[!=]==?\\s*[\\w.?]*\\brole\\b|\\bviewerRole\\s*[!=]==?\\s*["']${ROLE}["']`).test(line)) {
      push("single role compared with a role name");
    }
    if (/\.(includes|has)\(\s*[\w.?]+\.role\s*\)/.test(line)) push("single role tested against a list");
    if (/\blegacySingleRole\(/.test(line)) push("transition single role");
    if (/\.(eq|neq|in|not|match)\(\s*["']role["']/.test(line)) push("filter on the derived role column");
  });
  return hits;
}

function allowed(hit: Hit): boolean {
  if (LIBRARY.has(hit.file) && hit.rule !== "transition single role") return true;
  return (ALLOWED[hit.file] ?? []).some((a) => hit.text.includes(a.fragment));
}

describe("CLQ-19 D12: no permission decision from the derived single role", () => {
  const hits = DIRS.flatMap(sourceFiles).flatMap((file) => scan(file, fs.readFileSync(path.join(ROOT, file), "utf8")));

  it("the scanner catches each single-role pattern and passes the set forms", () => {
    const probe = [
      'if (hasPerm(ctx.role, "billing:view")) x();',
      'assertPerm(role, "staff:invite");',
      'if (session.role === "doctor") y();',
      'const owner = "owner" === m.role;',
      'if (BILLING.has(membership.role)) z();',
      'const p = ROLE_PERMISSIONS[options.role];',
      'roleHasPerm(r, "clinic:manage");',
      "const r = legacySingleRole(ctx.roles);",
      'q = q.in("role", ["doctor", "owner"]);',
    ].join("\n");
    expect(scan("features/probe.ts", probe).map((h) => h.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const clean = [
      'if (hasPerm(ctx.roles, "billing:view")) x();',
      'assertPerm(resolved.ctx.roles, "staff:invite");',
      'if (hasRole(ctx.roles, "owner")) y();',
      'hasPerm([role], "billing:view");',
      'const ok = hasPerm(existingRoles, "x");',
      'q = q.overlaps("roles", ["doctor", "owner"]);',
      "// if (ctx.role === \"owner\") is the old form",
    ].join("\n");
    expect(scan("features/probe.ts", clean)).toEqual([]);
  });

  it("no file outside the allow-list decides a permission from one role (no transition site is left)", () => {
    const offending = hits.filter((h) => !allowed(h)).map((h) => `${h.file}:${h.line} ${h.rule}: ${h.text}`);
    expect(offending).toEqual([]);
  });

});
