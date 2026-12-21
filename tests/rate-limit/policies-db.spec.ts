/**
 * V2-12A 12A-02 (D-14): the TypeScript policy table (`lib/rate-limit/policies.ts`) is the database's closed list
 * (`private.rate_limit_policies()`, migration 000160): same names, windows, limits and scopes. Local stack.
 */
import { describe, expect, it } from "vitest";
import { RATE_LIMIT_POLICIES } from "@/lib/rate-limit/policies";
import { psql } from "../helpers/sql";

describe("rate-limit policies", () => {
  it("lib/rate-limit/policies.ts mirrors private.rate_limit_policies() exactly", () => {
    const sql = psql("select bucket || '|' || window_s || '|' || max_hits || '|' || scope from private.rate_limit_policies()").sort();
    const ts = Object.entries(RATE_LIMIT_POLICIES)
      .map(([name, p]) => `${name}|${p.windowSeconds}|${p.limit}|${p.scope}`)
      .sort();
    expect(sql).toEqual(ts);
  });
});
