/**
 * GST of one SaaS invoice line in integer paise (V2-13b 13B-04; SUB §4). The only tax code in TypeScript; its SQL twin is
 * `billing_internal.tax_split` (000193); tests/billing/tax-split.spec.ts runs one case table against both.
 *
 * Half-up rounding per line (PostgreSQL `round(numeric)` semantics): intra-state supply (place of supply = the supplier's state)
 * gets CGST and SGST of half the rate each, rounded separately; inter-state gets IGST at the full rate.
 * 149900 at 18 % → 13491 + 13491 (intra) or 26982 (inter); total 176882.
 */

function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  // Non-negative amounts only: floor((2n + d) / 2d).
  return (2n * numerator + denominator) / (2n * denominator);
}

export interface TaxSplit {
  cgst: number;
  sgst: number;
  igst: number;
}

export function taxSplit(taxablePaise: number, rateBp: number, intra: boolean): TaxSplit {
  if (!Number.isSafeInteger(taxablePaise) || taxablePaise < 0) throw new RangeError("taxable paise must be a non-negative integer");
  if (!Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10_000) throw new RangeError("rate must be 0..10000 basis points");
  const taxable = BigInt(taxablePaise);
  if (intra) {
    // half the rate: taxable * (rate / 2) / 10000 = taxable * rate / 20000
    const half = Number(roundHalfUp(taxable * BigInt(rateBp), 20_000n));
    return { cgst: half, sgst: half, igst: 0 };
  }
  return { cgst: 0, sgst: 0, igst: Number(roundHalfUp(taxable * BigInt(rateBp), 10_000n)) };
}

export function invoiceTotal(taxablePaise: number, rateBp: number, intra: boolean): number {
  const t = taxSplit(taxablePaise, rateBp, intra);
  return taxablePaise + t.cgst + t.sgst + t.igst;
}
