/**
 * V2-13b 13B-04 (SUB §4; Shared rules "Money"): one case table for the TypeScript tax split (lib/billing/tax.ts) and its SQL twin
 * (billing_internal.tax_split), half-up per line: 149900 → 13491/13491 or 26982 (total 176882); the 50 % offer base 74950 → 6746/6746
 * (88442 intra) or 13491 (88441 inter); the 20 % offer base 119920 → 21586 (141506 inter) / 10793+10793 (141506 intra).
 */
import { describe, expect, it } from "vitest";
import { invoiceTotal, taxSplit } from "@/lib/billing/tax";
import { psql } from "../helpers/sql";

const CASES: Array<[number, number, boolean, { cgst: number; sgst: number; igst: number }, number]> = [
  [149_900, 1800, true, { cgst: 13_491, sgst: 13_491, igst: 0 }, 176_882],
  [149_900, 1800, false, { cgst: 0, sgst: 0, igst: 26_982 }, 176_882],
  [74_950, 1800, true, { cgst: 6_746, sgst: 6_746, igst: 0 }, 88_442],
  [74_950, 1800, false, { cgst: 0, sgst: 0, igst: 13_491 }, 88_441],
  [119_920, 1800, false, { cgst: 0, sgst: 0, igst: 21_586 }, 141_506],
  [119_920, 1800, true, { cgst: 10_793, sgst: 10_793, igst: 0 }, 141_506],
  [0, 1800, true, { cgst: 0, sgst: 0, igst: 0 }, 0],
  [1, 1800, true, { cgst: 0, sgst: 0, igst: 0 }, 1],
  [3, 1800, false, { cgst: 0, sgst: 0, igst: 1 }, 4],
  [25, 1800, true, { cgst: 2, sgst: 2, igst: 0 }, 29],
];

describe("tax split: TypeScript and SQL agree on one table", () => {
  it.each(CASES)("taxable %i at %i bp intra=%s", (taxable, rate, intra, split, total) => {
    expect(taxSplit(taxable, rate, intra)).toEqual(split);
    expect(invoiceTotal(taxable, rate, intra)).toBe(total);
  });

  it("billing_internal.tax_split gives the same rows", () => {
    const rows = CASES.map(([t, r, i], o) => `(${t}, ${r}, ${i}, ${o})`).join(", ");
    const [line] = psql(
      `select jsonb_agg(jsonb_build_array(x.cgst, x.sgst, x.igst) order by v.o) from (values ${rows}) as v(t, r, i, o), ` +
        "lateral billing_internal.tax_split(v.t::bigint, v.r::int, v.i::boolean) x",
    );
    expect(JSON.parse(line)).toEqual(CASES.map(([, , , s]) => [s.cgst, s.sgst, s.igst]));
  });
});
