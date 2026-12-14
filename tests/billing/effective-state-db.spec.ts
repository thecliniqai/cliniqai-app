/**
 * CLQ-23 (SUB §6.2, §6.3 T3; the 09E R-6 parity pattern): every row of the effective-state case table runs against
 * `billing_internal.effective_state` (pure, one psql call) and, for the rows on the platform's default settings, against
 * `billing_internal.tenant_access_level` on a real subscription row (synthetic clinics, removed afterwards). Both must agree with
 * the TypeScript twin (lib/billing/lifecycle.ts effectiveState / accessLevelAt) and with the table.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessLevelAt, effectiveState } from "@/lib/billing/lifecycle";
import { psql } from "../helpers/sql";
import { EFFECTIVE_CASES } from "./effective-state-cases";
import { normalise } from "./next-state-cases";

const DB_CASES = EFFECTIVE_CASES.map((c, i) => ({ c, i })).filter(({ c }) => c.dbAccess);
const tenantOf = (i: number) => `c1230000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;

let states: Record<string, unknown>[] = [];
const levels = new Map<number, string | null>();

beforeAll(() => {
  const input = JSON.stringify(EFFECTIVE_CASES.map((c) => ({ state: c.state, cfg: c.cfg, now: c.now })));
  if (input.includes("$cases$")) throw new Error("case table contains the dollar-quote tag");
  const [line] = psql(
    "select jsonb_agg(billing_internal.effective_state(c->'state', c->'cfg', (c->>'now')::timestamptz) order by o) " +
      `from jsonb_array_elements($cases$${input}$cases$::jsonb) with ordinality as t(c, o)`,
  );
  states = JSON.parse(line) as Record<string, unknown>[];

  // The access level reads the stored row (and the platform's buffer / the plan's grace): one clinic per default-settings row.
  const rows = JSON.stringify(DB_CASES.map(({ c, i }) => ({ id: tenantOf(i), state: { ...c.state, comp_until: c.compUntil } })));
  psql(
    `insert into public.tenants (id, name) select (r->>'id')::uuid, 'Synthetic CLQ23 Case ' || o from jsonb_array_elements($r$${rows}$r$::jsonb) with ordinality as t(r, o); ` +
      "update public.tenant_subscriptions s set status = x.status, trial_start = x.trial_start, trial_end = x.trial_end, " +
      "current_period_start = x.current_period_start, current_period_end = x.current_period_end, access_ends_at = x.access_ends_at, " +
      "cancel_at_period_end = x.cancel_at_period_end, canceled_at = x.canceled_at, cancel_source = x.cancel_source, " +
      "past_due_since = x.past_due_since, grace_until = x.grace_until, halted_at = x.halted_at, expired_at = x.expired_at, " +
      "purged_at = x.purged_at, funded_until = x.funded_until, provider_paid_count = x.provider_paid_count, comp_until = x.comp_until " +
      `from (select (r->>'id')::uuid as id, (jsonb_populate_record(null::public.tenant_subscriptions, r->'state')).* from jsonb_array_elements($r$${rows}$r$::jsonb) r) x ` +
      "where s.tenant_id = x.id",
  );
  const checks = JSON.stringify(DB_CASES.map(({ c, i }) => ({ id: tenantOf(i), now: c.now, i })));
  const [out] = psql(
    "select jsonb_object_agg(c->>'i', billing_internal.tenant_access_level((c->>'id')::uuid, (c->>'now')::timestamptz)) " +
      `from jsonb_array_elements($c$${checks}$c$::jsonb) c`,
  );
  for (const [k, v] of Object.entries(JSON.parse(out) as Record<string, string | null>)) levels.set(Number(k), v);
});

afterAll(() => {
  psql(`delete from public.tenants where id in (${DB_CASES.map(({ i }) => `'${tenantOf(i)}'`).join(", ")})`);
});

describe("effective_state (SQL) = effectiveState (TypeScript)", () => {
  it("evaluates every row", () => {
    expect(states).toHaveLength(EFFECTIVE_CASES.length);
    expect(DB_CASES.length).toBeGreaterThanOrEqual(15);
  });

  it.each(EFFECTIVE_CASES.map((c, i) => [c.name, c, i] as const))("%s", (_name, c, i) => {
    const ts = effectiveState(c.state, new Date(c.now), c.cfg);
    expect(states[i].status).toBe(c.status);
    expect(normalise(states[i])).toEqual(normalise(ts as never));
    if (c.dbAccess) {
      expect(levels.get(i), "tenant_access_level").toBe(c.level);
      expect(levels.get(i)).toBe(accessLevelAt(c.state, new Date(c.now), c.cfg, c.compUntil));
    }
  });
});
