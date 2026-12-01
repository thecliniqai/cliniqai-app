/**
 * V2-13b 13B-07 (SUB §14.7, §14.9 "Pure unit"): the credit-note split case table (full = exact reversal; partial by the invoice's own
 * ratio; final = remainder; the credit notes of an invoice sum exactly to it; CGST/SGST and IGST), each row run against `creditNoteSplit`
 * (TypeScript) and `billing_internal.credit_note_split` (SQL, migration 000188) on the local stack.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { creditNoteSplit, NO_PRIOR, type TaxLines } from "@/lib/billing/credit-note";
import { psql } from "../helpers/sql";

const FULL_INTRA: TaxLines = { taxable: 149_900, cgst: 13_491, sgst: 13_491, igst: 0, total: 176_882 };
const FULL_INTER: TaxLines = { taxable: 149_900, cgst: 0, sgst: 0, igst: 26_982, total: 176_882 };
const HALF_INTRA: TaxLines = { taxable: 74_950, cgst: 6_746, sgst: 6_746, igst: 0, total: 88_442 };
const DISCOUNT_INTER: TaxLines = { taxable: 119_920, cgst: 0, sgst: 0, igst: 21_586, total: 141_506 };

interface Row {
  name: string;
  invoice: TaxLines;
  prior: TaxLines;
  amount: number;
  want: TaxLines | null;
}

const ROWS: Row[] = [
  { name: "full refund of ₹884.42 (50 % invoice) → 74950 + 6746 + 6746, an exact reversal", invoice: HALF_INTRA, prior: NO_PRIOR, amount: 88_442,
    want: { taxable: 74_950, cgst: 6_746, sgst: 6_746, igst: 0, total: 88_442 } },
  { name: "full refund of ₹1,768.82 intra", invoice: FULL_INTRA, prior: NO_PRIOR, amount: 176_882, want: FULL_INTRA },
  { name: "full refund of ₹1,768.82 inter (IGST)", invoice: FULL_INTER, prior: NO_PRIOR, amount: 176_882, want: FULL_INTER },
  { name: "partial ₹500 intra: the invoice ratio, half-up; CGST/SGST split", invoice: FULL_INTRA, prior: NO_PRIOR, amount: 50_000,
    want: { taxable: 42_373, cgst: 3_814, sgst: 3_813, igst: 0, total: 50_000 } },
  { name: "partial ₹500 inter: IGST is the rest", invoice: FULL_INTER, prior: NO_PRIOR, amount: 50_000,
    want: { taxable: 42_373, cgst: 0, sgst: 0, igst: 7_627, total: 50_000 } },
  { name: "second partial ₹600 after ₹500", invoice: FULL_INTRA, prior: { taxable: 42_373, cgst: 3_814, sgst: 3_813, igst: 0, total: 50_000 },
    amount: 60_000, want: { taxable: 50_847, cgst: 4_577, sgst: 4_576, igst: 0, total: 60_000 } },
  { name: "final: the remainder of each line (credit notes sum exactly to the invoice)", invoice: FULL_INTRA,
    prior: { taxable: 93_220, cgst: 8_391, sgst: 8_389, igst: 0, total: 110_000 }, amount: 66_882,
    want: { taxable: 56_680, cgst: 5_100, sgst: 5_102, igst: 0, total: 66_882 } },
  { name: "more than is left: capped at the remainder", invoice: DISCOUNT_INTER, prior: { taxable: 100_000, cgst: 0, sgst: 0, igst: 18_000, total: 118_000 },
    amount: 50_000, want: { taxable: 19_920, cgst: 0, sgst: 0, igst: 3_586, total: 23_506 } },
  { name: "nothing left: no credit note", invoice: HALF_INTRA, prior: HALF_INTRA, amount: 100, want: null },
  { name: "a one-paisa refund", invoice: FULL_INTRA, prior: NO_PRIOR, amount: 1, want: { taxable: 1, cgst: 0, sgst: 0, igst: 0, total: 1 } },
];

describe("creditNoteSplit (TypeScript)", () => {
  it.each(ROWS.map((r) => [r.name, r] as const))("%s", (_n, r) => {
    const got = creditNoteSplit(r.invoice, r.prior, r.amount);
    expect(got).toEqual(r.want);
    if (got) expect(got.taxable + got.cgst + got.sgst + got.igst).toBe(got.total);
  });

  it("two partials and the final remainder add up to the invoice exactly, line by line", () => {
    let prior = { ...NO_PRIOR };
    for (const amount of [50_000, 60_000, 66_882]) {
      const cn = creditNoteSplit(FULL_INTRA, prior, amount)!;
      prior = { taxable: prior.taxable + cn.taxable, cgst: prior.cgst + cn.cgst, sgst: prior.sgst + cn.sgst, igst: prior.igst + cn.igst, total: prior.total + cn.total };
    }
    expect(prior).toEqual(FULL_INTRA);
  });
});

describe("creditNoteSplit = billing_internal.credit_note_split (SQL)", () => {
  let sql: Array<TaxLines | null> = [];
  beforeAll(() => {
    const values = ROWS.map((r, i) => {
      const a = r.invoice;
      const p = r.prior;
      return `(${i}, ${a.taxable}, ${a.cgst}, ${a.sgst}, ${a.igst}, ${a.total}, ${p.taxable}, ${p.cgst}, ${p.sgst}, ${p.igst}, ${p.total}, ${r.amount})`;
    }).join(", ");
    const [line] = psql(
      "select jsonb_agg((select to_jsonb(x) from billing_internal.credit_note_split(v.a, v.b, v.c, v.d, v.e, v.f, v.g, v.h, v.j, v.k, v.amount) x) order by v.i) " +
        `from (values ${values}) v(i, a, b, c, d, e, f, g, h, j, k, amount)`,
    );
    sql = JSON.parse(line);
  });
  it.each(ROWS.map((r, i) => [r.name, r, i] as const))("%s", (_n, r, i) => {
    expect(sql[i]).toEqual(creditNoteSplit(r.invoice, r.prior, r.amount));
  });
});
