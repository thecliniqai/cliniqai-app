/**
 * The GST credit-note split (V2-13b 13B-07; SUBSCRIPTIONS_AND_PLANS §14.7, review addendum 4 fix 2). The TypeScript twin of
 * `billing_internal.credit_note_split` (migration 000193); tests/billing/credit-note-split.spec.ts runs one case table against both.
 *
 * Always from the invoice's OWN lines, never from the plan price:
 * - a full refund (or the final credit note against an invoice) takes the remainder of each line: an exact reversal when nothing came
 *   before, so the credit notes of an invoice never add up to more than it;
 * - a partial refund uses the invoice's ratio: taxable = refund × invoice taxable ÷ invoice total, half-up; the tax is the rest, split
 *   like the original (IGST, or CGST = half-up of the tax in the invoice's CGST:SGST proportion, SGST the rest), each line capped at
 *   its remainder.
 */

export interface TaxLines {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
}

export const NO_PRIOR: TaxLines = { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 };

function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** The credit note of `amount` paise against `invoice`, after the `prior` credit notes; null when nothing is left to credit. */
export function creditNoteSplit(invoice: TaxLines, prior: TaxLines, amount: number): TaxLines | null {
  const rem = {
    taxable: invoice.taxable - prior.taxable,
    cgst: invoice.cgst - prior.cgst,
    sgst: invoice.sgst - prior.sgst,
    igst: invoice.igst - prior.igst,
    total: invoice.total - prior.total,
  };
  if (rem.total <= 0 || !Number.isSafeInteger(amount) || amount <= 0) return null;
  const value = Math.min(amount, rem.total);
  if (value === rem.total) return { ...rem, total: value };
  let taxable = Math.min(Number(roundHalfUp(BigInt(value) * BigInt(invoice.taxable), BigInt(invoice.total))), rem.taxable);
  const tax = value - taxable;
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  if (invoice.igst > 0) {
    igst = Math.min(tax, rem.igst);
  } else if (invoice.cgst + invoice.sgst > 0) {
    cgst = Math.min(Number(roundHalfUp(BigInt(tax) * BigInt(invoice.cgst), BigInt(invoice.cgst + invoice.sgst))), rem.cgst);
    sgst = Math.min(tax - cgst, rem.sgst);
  }
  taxable = value - cgst - sgst - igst;
  return { taxable, cgst, sgst, igst, total: value };
}
