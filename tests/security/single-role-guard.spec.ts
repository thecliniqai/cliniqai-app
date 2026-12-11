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
 *   5. `legacySingleRole(` outside the listed transition sites;
 *   6. a PostgREST filter on the derived column (`.eq("role", …)`, `.in("role", …)`): filter on `roles` (`.overlaps`, `.contains`).
 * The contexts carry no single role at all (`ServiceContext.roles`, `ActiveMembership.roles`), so most of these would also be
 * compile errors; this spec covers the rest (database rows, props, literals).
 *
 * ALLOWED lists the few hits that are not a permission decision, each with its reason. PENDING_UI_LANE lists the client
 * components and transition sites the CLQ-19 UI lane moves to `roles`; each entry must still match (a fixed site must be
 * removed from the list, so the list only shrinks).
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
  "features/settings/actions.ts": [
    { fragment: 'input?.role === "owner" || input?.role === "admin"', why: "the role ASKED FOR in the legacy edit input (recent-auth step), not a held role" },
  ],
  "features/notifications/service.ts": [
    { fragment: 'role === "owner" || role === "admin"', why: "the per-role audience table inside notificationAudienceRoles, iterated over the whole set" },
    { fragment: 'role === "doctor" || role === "receptionist" || role === "nurse"', why: "the same audience table" },
  ],
  "app/(auth)/join/page.tsx": [{ fragment: 'typeof d.role === "string"', why: "shape check of the invitation preview (display)" }],
};

/**
 * CLQ-19 transition (UI lane): client components that still take ONE role prop, and the server sites that hand it to them.
 * Display only: the database decides every read and write. Each entry disappears when the UI lane passes `roles`.
 */
const PENDING_UI_LANE: Record<string, string[]> = {
  "components/patients/profile/documents-tab.tsx": ['hasPerm(role, "labs:edit")'],
  "components/patients/profile/history-tab.tsx": ['hasPerm(role, "consultations:view")'],
  "components/patients/profile/overview-tab.tsx": ['hasPerm(role, "patients:edit")', 'role === "doctor"'],
  "components/patients/profile/consent-tab.tsx": ['hasPerm(role, "patients:edit")', 'hasPerm(role, "exports:create")'],
  "components/patients/profile/profile-header.tsx": ['hasPerm(role, "patients:edit")'],
  "components/patients/profile/billing-tab.tsx": ['hasPerm(role, "billing:collect")'],
  "components/shell/user-menu.tsx": ['role === "owner"'],
  "components/settings/team/team-view.tsx": ['viewerRole === "owner"'],
  "components/profile/user-profile-form.tsx": ['membership.role === "doctor"'],
  "app/(dashboard)/layout.tsx": ["legacySingleRole(membership.roles)"],
  "app/(dashboard)/patients/[id]/layout.tsx": ["legacySingleRole(ctx.roles)"],
  "app/(dashboard)/schedule/page.tsx": ["legacySingleRole(ctx.roles)"],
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
    if (/\blegacySingleRole\(/.test(line) && file !== "lib/permissions/index.ts") push("transition single role");
    if (/\.(eq|neq|in|not|match)\(\s*["']role["']/.test(line)) push("filter on the derived role column");
  });
  return hits;
}

function allowed(hit: Hit): boolean {
  if (LIBRARY.has(hit.file) && hit.rule !== "transition single role") return true;
  return (ALLOWED[hit.file] ?? []).some((a) => hit.text.includes(a.fragment));
}

function pending(hit: Hit): boolean {
  return (PENDING_UI_LANE[hit.file] ?? []).some((fragment) => hit.text.includes(fragment)) || (hit.file in PENDING_UI_LANE && hit.file.startsWith("components/"));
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

  it("no file outside the allow-list and the UI-lane transition list decides a permission from one role", () => {
    const offending = hits.filter((h) => !allowed(h) && !pending(h)).map((h) => `${h.file}:${h.line} ${h.rule}: ${h.text}`);
    expect(offending).toEqual([]);
  });

  it("every transition entry still matches (remove an entry once the UI lane moved it to roles)", () => {
    const stale: string[] = [];
    for (const [file, fragments] of Object.entries(PENDING_UI_LANE)) {
      for (const fragment of fragments) {
        if (!hits.some((h) => h.file === file && h.text.includes(fragment))) stale.push(`${file}: ${fragment}`);
      }
    }
    expect(stale).toEqual([]);
  });
});
