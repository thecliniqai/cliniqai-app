/**
 * V2-11 11-04 (D-16; 03 hand-off "MFA factor notification emails"): account notices sent after a change the user made (or
 * that someone made with their session). No code, no link, no PHI, no clinic data: what changed and what to do if it was
 * not them.
 */
import type { EmailTag } from "../types";

export type AccountNoticeKind = "factor_added" | "factor_removed" | "email_changed";

const NOTICES: Record<AccountNoticeKind, { subject: string; lines: string[] }> = {
  factor_added: {
    subject: "Two-step sign-in was turned on for your ClinicOS account",
    lines: [
      "An authenticator app was added to your ClinicOS account. Signing in and sensitive changes now ask for its code.",
      "If you did not do this, reset your password from the ClinicOS sign-in page now and tell your clinic administrator.",
    ],
  },
  factor_removed: {
    subject: "Two-step sign-in was turned off for your ClinicOS account",
    lines: [
      "The authenticator app was removed from your ClinicOS account. Signing in now asks only for your password.",
      "If you did not do this, reset your password from the ClinicOS sign-in page now and tell your clinic administrator.",
    ],
  },
  email_changed: {
    subject: "Your ClinicOS sign-in email was changed",
    lines: [
      "The sign-in email of your ClinicOS account was changed. This address no longer signs in.",
      "If you did not do this, contact ClinicOS support from your clinic at once.",
    ],
  },
};

export function renderAccountNotice(kind: AccountNoticeKind): { subject: string; html: string; text: string; tag: EmailTag } {
  const notice = NOTICES[kind];
  return {
    subject: notice.subject,
    tag: "account-notice",
    html: [`<h2>${notice.subject}</h2>`, ...notice.lines.map((l) => `<p>${l}</p>`)].join("\n") + "\n",
    text: [notice.subject, "", ...notice.lines].join("\n") + "\n",
  };
}
