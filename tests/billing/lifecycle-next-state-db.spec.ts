/**
 * V2-13b 13B-01 (D-6, the 09E R-6 parity pattern): every `sql: true` row of the lifecycle case table runs against
 * `billing_internal.provider_next_state` (migration 000180) on the local stack, and must give the same transition and the same
 * stored state as `nextState` (lib/billing/lifecycle.ts). One psql call evaluates the whole table (pure function, no rows written).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { nextState } from "@/lib/billing/lifecycle";
import { psql } from "../helpers/sql";
import { NEXT_STATE_CASES, normalise } from "./next-state-cases";

const SQL_CASES = NEXT_STATE_CASES.filter((c) => c.sql);

interface SqlResult {
  state: Record<string, unknown>;
  transition: string | null;
  event_type: string | null;
}

let results: SqlResult[] = [];

beforeAll(() => {
  const input = JSON.stringify(
    SQL_CASES.map((c) => ({ state: c.state, snapshot: c.event.kind === "provider" ? c.event.snapshot : null, cfg: c.cfg, now: c.now })),
  );
  if (input.includes("$cases$")) throw new Error("case table contains the dollar-quote tag");
  const [line] = psql(
    "select jsonb_agg(billing_internal.provider_next_state(c->'state', c->'snapshot', c->'cfg', (c->>'now')::timestamptz) order by o) " +
      `from jsonb_array_elements($cases$${input}$cases$::jsonb) with ordinality as t(c, o)`,
  );
  results = JSON.parse(line) as SqlResult[];
});

describe("provider_next_state (SQL) = nextState (TypeScript) on every SQL row of the case table", () => {
  it("evaluates every SQL row", () => {
    expect(SQL_CASES.length).toBeGreaterThanOrEqual(25);
    expect(results).toHaveLength(SQL_CASES.length);
  });

  it.each(SQL_CASES.map((c, i) => [c.name, c, i] as const))("%s", (_name, c, i) => {
    const sql = results[i];
    const ts = nextState(c.state, c.event, new Date(c.now), c.cfg);
    expect(sql.transition).toBe(c.transition);
    expect(sql.transition).toBe(ts.transition);
    expect(sql.event_type).toBe(ts.event_type);
    expect(normalise(sql.state)).toEqual(normalise(ts.state as never));
  });
});
