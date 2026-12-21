/**
 * The SUB §4 billing anchor (V2-13b 13B-02): the first debit of a trial is at 10:00 IST on the IST date of the authorisation plus the
 * trial days ("day 15", counting the signup day as day 1). IST has no daylight saving, so the offset is fixed at +05:30.
 * `billing_internal.provider_next_state` computes the same instant in SQL (`(IST date + days) + 10:00 at time zone Asia/Kolkata`);
 * tests/billing/anchor.spec.ts checks IST midnight and month ends.
 */

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** 10:00 IST on (the IST calendar date of `now`) + `days`. */
export function trialFirstChargeAt(now: Date, days: number): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  // 10:00 IST = 04:30 UTC on the same calendar date.
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + days, 4, 30, 0, 0));
}
