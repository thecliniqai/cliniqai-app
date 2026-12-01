/**
 * V2-13b 13B-03 (SUB §6.3): owner billing notices. Email is the only live channel at UAT (D-12). Each notice names the date (IST) and,
 * for debits, the amount as "₹1,499 + GST (₹1,768.82)"; it points to the in-app page by its path only (`/settings/billing` or
 * `/billing/locked`, which need sign-in). No notice ever carries a link, a storage host, a signed URL, `token=` or a coupon code
 * (tests/billing/notices-no-links.spec.ts checks every one). Fixed texts; the clinic name is escaped.
 */
import { formatINR } from "@/lib/money/format";
import type { EmailTag } from "../types";

export type BillingNoticeKind =
  | "debit_3d"
  | "debit_1d"
  | "grace_2d"
  | "grace_1d"
  | "period_end_3d"
  | "archive_7d"
  | "archive_1d"
  | "purge_30d"
  | "purge_7d"
  | "purge_1d";

export const BILLING_NOTICE_KINDS: readonly BillingNoticeKind[] = [
  "debit_3d",
  "debit_1d",
  "grace_2d",
  "grace_1d",
  "period_end_3d",
  "archive_7d",
  "archive_1d",
  "purge_30d",
  "purge_7d",
  "purge_1d",
];

export interface BillingNoticeInput {
  kind: BillingNoticeKind;
  clinicName: string;
  /** The instant the notice is about (debit, grace end, period end, archive, purge). */
  at: string;
  /** The charge in paise (debit notices). */
  chargePaise: number | null;
}

const BASE_PAISE = 149_900;

function istDate(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "long", year: "numeric" });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

function lines(input: BillingNoticeInput): { subject: string; body: string[] } {
  const date = istDate(input.at);
  const price = `${formatINR(BASE_PAISE)} + GST (${formatINR(input.chargePaise ?? 176_882)})`;
  switch (input.kind) {
    case "debit_3d":
    case "debit_1d":
      return {
        subject: `${price} will be debited on ${date}`,
        body: [
          `Your ClinicOS subscription for ${input.clinicName} renews on ${date}: ${price} will be debited through your AutoPay.`,
          "Nothing to do if this is fine. To cancel or change the payment method, sign in to ClinicOS and open Settings → Plan & billing (/settings/plan). You can cancel anytime.",
        ],
      };
    case "grace_2d":
    case "grace_1d":
      return {
        subject: `Payment failed: update your payment method before ${date}`,
        body: [
          `We could not collect the ClinicOS payment for ${input.clinicName}. The bank retries automatically.`,
          `If the payment does not go through, access pauses on ${date}. Your data stays safe. Sign in to ClinicOS and open Settings → Plan & billing (/settings/plan) to update the payment method.`,
        ],
      };
    case "period_end_3d":
      return {
        subject: `Your ClinicOS access ends on ${date}`,
        body: [
          `Your ClinicOS subscription for ${input.clinicName} was cancelled; access continues until ${date}.`,
          "Before then you can resume the subscription, or download your data: sign in to ClinicOS and open Settings → Plan & billing (/settings/plan).",
        ],
      };
    case "archive_7d":
    case "archive_1d":
      return {
        subject: `Download your clinic data before ${date}`,
        body: [
          `Access to ClinicOS for ${input.clinicName} is paused. Your data will be archived on ${date}; it stays recoverable until the purge date.`,
          "Sign in to ClinicOS to renew or to download your data (/billing/locked).",
        ],
      };
    case "purge_30d":
    case "purge_7d":
    case "purge_1d":
      return {
        subject: `Your clinic data will be permanently deleted on ${date}`,
        body: [
          `The archived ClinicOS data of ${input.clinicName} will be permanently deleted on ${date}. You are responsible for keeping the patient records the law requires.`,
          "Sign in to ClinicOS to renew or to download your data before then (/billing/locked).",
        ],
      };
  }
}

export function renderBillingNotice(input: BillingNoticeInput): { subject: string; html: string; text: string; tag: EmailTag } {
  const { subject, body } = lines(input);
  return {
    subject,
    tag: "billing-notice",
    html: [`<h2>${escapeHtml(subject)}</h2>`, ...body.map((l) => `<p>${escapeHtml(l)}</p>`)].join("\n") + "\n",
    text: [subject, "", ...body].join("\n") + "\n",
  };
}

/** 13B-04: the invoice of a captured charge is in the app (download in Settings → Billing); no attachment, no link. */
export function renderInvoiceIssued(input: { number: string; totalPaise: number }): { subject: string; html: string; text: string; tag: EmailTag } {
  const subject = `Payment received: ClinicOS invoice ${input.number}`;
  const body = [
    `We received your payment of ${formatINR(input.totalPaise)}. Your GST invoice ${input.number} is ready.`,
    "Sign in to ClinicOS and open Settings → Plan & billing (/settings/plan) to download it.",
  ];
  return {
    subject,
    tag: "billing-notice",
    html: [`<h2>${escapeHtml(subject)}</h2>`, ...body.map((l) => `<p>${escapeHtml(l)}</p>`)].join("\n") + "\n",
    text: [subject, "", ...body].join("\n") + "\n",
  };
}

/**
 * V2-13c 13C-04 (SUB §6.3 T11 "at"): "Data permanently deleted" with the deletion certificate's id and its counts summary. The owner
 * account still exists (only the clinic was purged); no link to clinic data (there is none left).
 */
export function renderDataPurged(input: { clinicName: string; certificateId: string; rows: number; objects: number; purgedAt: string }): {
  subject: string;
  html: string;
  text: string;
  tag: EmailTag;
} {
  const subject = `The data of ${input.clinicName} has been permanently deleted`;
  const body = [
    `As announced, the archived ClinicOS data of ${input.clinicName} was permanently deleted on ${istDate(input.purgedAt)}: ${input.rows} records and ${input.objects} stored files.`,
    `Deletion certificate: ${input.certificateId}. Copies may persist in encrypted backups for up to 30 days.`,
    "Our own billing records about the clinic (GST invoices and payments) are kept as the law requires.",
  ];
  return {
    subject,
    tag: "billing-notice",
    html: [`<h2>${escapeHtml(subject)}</h2>`, ...body.map((l) => `<p>${escapeHtml(l)}</p>`)].join("\n") + "\n",
    text: [subject, "", ...body].join("\n") + "\n",
  };
}
