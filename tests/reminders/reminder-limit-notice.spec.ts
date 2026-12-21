/**
 * CLQ-16: the owner's appointment-reminder limit email (lib/email/templates/reminder-limit-notice.ts). Neither threshold carries a link,
 * a storage host, a signed URL or a token (the in-app pages are named by path only, like the billing notices); both say that other
 * messages still go and that skipped reminders are not sent later; a hostile clinic name is escaped in the HTML part.
 */
import { describe, expect, it } from "vitest";
import { renderReminderLimitNotice } from "@/lib/email/templates/reminder-limit-notice";

/** The billing notices' list (tests/billing/notices-no-links.spec.ts): a link, a storage host, a signed-URL or token parameter. */
const FORBIDDEN_IN_NOTICES: RegExp[] = [
  /https?:\/\//i,
  /\bwww\./i,
  /supabase\.(co|in|net)/i,
  /storage\/v1/i,
  /token=/i,
  /[?&](sig|signature|x-amz-[a-z-]+|expires)=/i,
];

describe("reminder limit notice (CLQ-16)", () => {
  it.each([80, 100] as const)("%s %%: counts, month and the rule; no link, no token", (threshold) => {
    const n = renderReminderLimitNotice({ threshold, clinicName: "Synthetic Clinic", month: "2026-12-01", sent: threshold === 100 ? 300 : 240, limit: 300 });
    for (const part of [n.subject, n.text, n.html]) {
      for (const pattern of FORBIDDEN_IN_NOTICES) expect(part, `${threshold}: ${pattern}`).not.toMatch(pattern);
    }
    expect(n.tag).toBe("reminder-limit-notice");
    expect(n.text).toContain("December 2026");
    expect(n.text).toContain(`${threshold === 100 ? 300 : 240} of its 300 automated appointment reminders`);
    expect(n.text).toContain("not sent later");
    expect(n.text).toContain("still go");
  });

  it("100 %: the subject says the limit is reached and the text names the missed-reminder list by path", () => {
    const n = renderReminderLimitNotice({ threshold: 100, clinicName: "Synthetic Clinic", month: "2026-12-01", sent: 300, limit: 300 });
    expect(n.subject).toBe("Appointment reminder limit reached for December 2026");
    expect(n.text).toContain("/schedule/missed-reminders");
  });

  it("80 %: the subject gives the count", () => {
    const n = renderReminderLimitNotice({ threshold: 80, clinicName: "Synthetic Clinic", month: "2027-01-01", sent: 245, limit: 300 });
    expect(n.subject).toBe("245 of 300 appointment reminders used for January 2027");
  });

  it("a hostile clinic name is escaped in the HTML part", () => {
    const n = renderReminderLimitNotice({ threshold: 100, clinicName: '<a href="x">Clinic</a>', month: "2026-12-01", sent: 1, limit: 1 });
    expect(n.html).not.toContain("<a href");
    expect(n.html).toContain("&lt;a href=");
  });
});
