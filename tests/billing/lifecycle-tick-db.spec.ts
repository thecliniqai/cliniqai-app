/**
 * V2-13b 13B-03 (D-6): every time-rule row of the case table (`event.kind === "tick"`: T3 time rule, T5, T6, T7, T9 and the no-ops)
 * runs against `billing_internal.tick_next_state` (SQL) and `nextState` (TypeScript); both must give the same transition, event type
 * and state. 13B-01 specified these rows in TypeScript (`sql: false`); this is their SQL twin.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { nextState } from "@/lib/billing/lifecycle";
import { psql } from "../helpers/sql";
import { NEXT_STATE_CASES, normalise } from "./next-state-cases";

const TICK_CASES = NEXT_STATE_CASES.filter((c) => c.event.kind === "tick");

let results: Array<{ state: Record<string, unknown>; transition: string | null; event_type: string | null }> = [];

beforeAll(() => {
  const input = JSON.stringify(TICK_CASES.map((c) => ({ state: c.state, cfg: c.cfg, now: c.now })));
  if (input.includes("$cases$")) throw new Error("case table contains the dollar-quote tag");
  const [line] = psql(
    "select jsonb_agg(billing_internal.tick_next_state(c->'state', c->'cfg', (c->>'now')::timestamptz) order by o) " +
      `from jsonb_array_elements($cases$${input}$cases$::jsonb) with ordinality as t(c, o)`,
  );
  results = JSON.parse(line);
});

describe("tick_next_state (SQL) = nextState tick (TypeScript)", () => {
  it("evaluates every tick row", () => {
    expect(TICK_CASES.length).toBeGreaterThanOrEqual(6);
    expect(results).toHaveLength(TICK_CASES.length);
  });

  it.each(TICK_CASES.map((c, i) => [c.name, c, i] as const))("%s", (_name, c, i) => {
    const sql = results[i];
    const ts = nextState(c.state, c.event, new Date(c.now), c.cfg);
    expect(sql.transition).toBe(c.transition);
    expect(sql.transition).toBe(ts.transition);
    expect(sql.event_type).toBe(ts.event_type);
    expect(normalise(sql.state)).toEqual(normalise(ts.state as never));
  });
});
