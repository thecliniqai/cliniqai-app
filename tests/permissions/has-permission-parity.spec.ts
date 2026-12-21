/**
 * `has_permission` parity (V2-05 05-01b; roadmap test "the has_permission parity unit test"; ADR-006 / C19, R-41).
 *
 * The app decides with `lib/permissions` (`ROLE_PERMISSIONS`, `hasPerm`); the database decides with the hard-coded
 * CASE in `authz.role_has_permission` (migration 000046). `public.permission_matrix()` expands that CASE into every
 * (role, permission) pair it grants. For every role and every key (the owner's `*` expanded through `hasPerm`) the two
 * answers must agree, and neither side may know a key or role the other lacks. A one-key edit in either source fails
 * here (evidence/05a/05-01b/parity-one-key-edit.txt). Local stack only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { UserRole } from "@/lib/db/types";
import { hasPerm, PERMISSION_KEYS, ROLE_PERMISSIONS } from "@/lib/permissions";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql } from "../helpers/sql";

const ROLES = Object.keys(ROLE_PERMISSIONS) as UserRole[];
let sqlPairs: Set<string>;
let sqlRoles: Set<string>;
let sqlKeys: Set<string>;

beforeAll(async () => {
  const { data, error } = await getAdminClient().rpc("permission_matrix");
  if (error || !data) throw new Error(`permission_matrix failed: ${error?.message}`);
  sqlPairs = new Set(data.map((r) => `${r.role}|${r.perm}`));
  sqlRoles = new Set(data.map((r) => r.role));
  sqlKeys = new Set(data.map((r) => r.perm));
});

describe("lib/permissions and authz.role_has_permission agree", () => {
  it.each(ROLES)("%s: every key has the same answer in TypeScript and SQL", (role) => {
    const mismatches = PERMISSION_KEYS.filter((key) => hasPerm(role, key) !== sqlPairs.has(`${role}|${key}`));
    expect(mismatches).toEqual([]);
  });

  it("SQL grants no key the TypeScript union lacks, and knows every key (the owner holds all of them)", () => {
    expect([...sqlKeys].filter((k) => !(PERMISSION_KEYS as readonly string[]).includes(k))).toEqual([]);
    const ownerKeys = [...sqlPairs].filter((p) => p.startsWith("owner|")).map((p) => p.slice("owner|".length));
    expect(ownerKeys.sort()).toEqual([...PERMISSION_KEYS].sort());
  });

  it("SQL knows exactly the roles of ROLE_PERMISSIONS", () => {
    expect([...sqlRoles].sort()).toEqual([...ROLES].sort());
  });

  it("the PO-3 set holds on both sides (R-6)", () => {
    for (const [role, key, want] of [
      ["receptionist", "billing:collect", true],
      ["receptionist", "billing:view", true],
      ["receptionist", "patients:edit", true],
      ["admin", "billing:collect", true],
      ["doctor", "billing:collect", false],
      ["nurse", "billing:collect", false],
    ] as const) {
      expect(hasPerm(role, key), `${role} ${key} (TS)`).toBe(want);
      expect(sqlPairs.has(`${role}|${key}`), `${role} ${key} (SQL)`).toBe(want);
    }
  });
});

describe("CLQ-19 (D11): the union over a role set agrees with authz.roles_have_permission", () => {
  it("every non-empty subset of the five roles × every key: TypeScript hasPerm(set) = SQL roles_have_permission(set)", () => {
    const subsets: UserRole[][] = [];
    for (let mask = 1; mask < 1 << ROLES.length; mask++) subsets.push(ROLES.filter((_, i) => mask & (1 << i)));
    expect(subsets).toHaveLength(31);
    // One SQL statement answers every (subset, key) pair.
    const values = subsets.map((s, i) => `(${i}, array[${s.map((r) => `'${r}'`).join(",")}]::text[])`).join(",");
    const keys = PERMISSION_KEYS.map((k) => `'${k}'`).join(",");
    const rows = psql(
      `select s.i || '|' || k || '|' || authz.roles_have_permission(s.roles, k) from (values ${values}) as s(i, roles) cross join unnest(array[${keys}]) k`,
    );
    expect(rows).toHaveLength(31 * PERMISSION_KEYS.length);
    const mismatches = rows.filter((row) => {
      const [i, key, answer] = row.split("|");
      return hasPerm(subsets[Number(i)]!, key as (typeof PERMISSION_KEYS)[number]) !== (answer === "true");
    });
    expect(mismatches).toEqual([]);
  });
});
