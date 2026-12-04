/**
 * V2-13b 13B-03 (SUB §6.3, T-13B-06): no owner billing notice carries a link, a storage host, a signed URL, `token=` or a coupon code;
 * each points to the in-app page by path only. Every kind is rendered with fixtures, including a hostile clinic name.
 */
import { describe, expect, it } from "vitest";
import { BILLING_NOTICE_KINDS, renderBillingNotice } from "@/lib/email/templates/billing-notice";

/** A link, a storage host or a signed-URL / token parameter, or a 12-character Crockford code (13B-06 coupon codes). */
export const FORBIDDEN_IN_NOTICES: RegExp[] = [
  /https?:\/\//i,
  /\bwww\./i,
  /supabase\.(co|in|net)/i,
  /storage\/v1/i,
  /token=/i,
  /[?&](sig|signature|x-amz-[a-z-]+|expires)=/i,
  /\b[0-9A-HJKMNP-TV-Z]{12}\b/,
];

const HOSTILE = 'Synthetic <a href="https://evil.example/x?token=abc">Clinic</a>';

describe("billing notices: no link, no storage host, no signed URL, no token, no code", () => {
  it.each(BILLING_NOTICE_KINDS)("%s", (kind) => {
    const notice = renderBillingNotice({ kind, clinicName: "Synthetic Clinic", at: "2026-12-24T04:30:00Z", chargePaise: 176_882 });
    for (const part of [notice.subject, notice.text, notice.html]) {
      for (const pattern of FORBIDDEN_IN_NOTICES) expect(part, `${kind}: ${pattern}`).not.toMatch(pattern);
    }
    expect(notice.text).toMatch(/\/settings\/plan|\/billing\/locked/);
    expect(notice.tag).toBe("billing-notice");
  });

  it("debit notices name the date in IST and the price as ₹1,499 + GST (₹1,768.82)", () => {
    const notice = renderBillingNotice({ kind: "debit_3d", clinicName: "Synthetic Clinic", at: "2026-12-24T04:30:00Z", chargePaise: 176_882 });
    expect(notice.subject).toBe("₹1,499 + GST (₹1,768.82) will be debited on 24 December 2026");
  });

  it("a hostile clinic name is escaped in the HTML part", () => {
    const notice = renderBillingNotice({ kind: "grace_1d", clinicName: HOSTILE, at: "2026-12-24T04:30:00Z", chargePaise: 176_882 });
    expect(notice.html).not.toContain("<a href");
    expect(notice.html).toContain("&lt;a href=");
  });

  it("the check itself catches a signed storage URL (the regex is not vacuous)", () => {
    const leaked = "Download: https://abc.supabase.co/storage/v1/object/sign/docs/x.pdf?token=eyJ";
    expect(FORBIDDEN_IN_NOTICES.some((p) => p.test(leaked))).toBe(true);
  });
});
