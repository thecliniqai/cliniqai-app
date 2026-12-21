/**
 * Privacy requests (V2-13 13-02; P1-11, D-9, D-10): the closed lists and the input contracts shared by the actions, the service and the
 * staff UI. Copy lives here so the register, the patient record and the dialogs say the same thing.
 */
import { z } from "zod";

export const PRIVACY_REQUEST_KINDS = ["access", "correction", "erasure", "grievance", "consent_withdrawal"] as const;
export type PrivacyRequestKind = (typeof PRIVACY_REQUEST_KINDS)[number];

export const PRIVACY_REQUEST_STATUSES = ["received", "scheduled", "executed", "withdrawn", "rejected"] as const;
export type PrivacyRequestStatus = (typeof PRIVACY_REQUEST_STATUSES)[number];

export const PRIVACY_DECISIONS = ["restrict", "erase", "reject", "fulfil"] as const;
export type PrivacyDecision = (typeof PRIVACY_DECISIONS)[number];

export const KIND_LABELS: Record<PrivacyRequestKind, string> = {
  access: "Access to records",
  correction: "Correction",
  erasure: "Erasure",
  grievance: "Grievance",
  consent_withdrawal: "Consent withdrawal",
};

export const STATUS_LABELS: Record<PrivacyRequestStatus, string> = {
  received: "Received",
  scheduled: "Erasure scheduled",
  executed: "Done",
  withdrawn: "Withdrawn",
  rejected: "Rejected",
};

export const DECISION_LABELS: Record<PrivacyDecision, string> = {
  restrict: "Restrict the record",
  erase: "Erase",
  reject: "Reject",
  fulfil: "Mark as fulfilled",
};

/** What each erasure decision does, shown in the decide dialog. */
export const DECISION_HELP: Record<PrivacyDecision, string> = {
  restrict:
    "The record is hidden from all staff except the owner, becomes read-only and receives no messages. Share links stop working. You can lift a restriction later.",
  erase:
    "The record is restricted now. Messages, reminders and share links are deleted. Clinical notes, prescriptions, files and bills are kept under the legal retention period and anonymised when it ends. This cannot be undone once it runs.",
  reject: "The request is closed without a change. Give the reason you will tell the patient.",
  fulfil: "The request is closed as done.",
};

export const COOLOFF_NOTE =
  "You also recorded this request, so the erasure waits 24 hours before it runs. You can withdraw it until then.";

export const RESTRICTED_BANNER =
  "This patient's record is restricted under a privacy request. Only the owner can see it, and it cannot be changed.";
export const ERASED_BANNER =
  "This patient asked to be erased. Messages and share links were deleted. The clinical record is kept, read-only, until the legal retention period ends.";

/** The settings page's title and navigation label (`/settings/privacy`). */
export const PRIVACY_SETTINGS_TITLE = "Privacy requests";

/** Decision due 30 days after receipt (D-9). */
export const DUE_DAYS = 30;

const guid = z.string().guid();
const reason = z.string().trim().min(3, "Give a reason of at least 3 characters.").max(500, "Keep the reason under 500 characters.");

export const createRequestSchema = z
  .object({
    patientId: guid,
    kind: z.enum(PRIVACY_REQUEST_KINDS),
    note: z.string().trim().max(1000, "Keep the note under 1,000 characters.").optional(),
  })
  .strict();

export const decideRequestSchema = z.object({ requestId: guid, decision: z.enum(PRIVACY_DECISIONS), reason }).strict();

export const withdrawRequestSchema = z.object({ requestId: guid }).strict();

export const liftRestrictionSchema = z.object({ patientId: guid, reason }).strict();

export const retentionSettingsSchema = z.object({ clinicalYears: z.number().int().min(3).max(10) }).strict();

/** The register's URL filters (server-side, paginated). */
export const registerFilterSchema = z.object({
  view: z.enum(["open", "overdue", "decided", "all"]).catch("open"),
  page: z.coerce.number().int().min(1).max(1000).catch(1),
});
export type RegisterFilter = z.infer<typeof registerFilterSchema>;

export const REGISTER_PAGE_SIZE = 25;

/** The register row a page renders (no note text: the note is shown only on the patient record). */
export interface PrivacyRequestRow {
  id: string;
  patientId: string;
  patientName: string | null;
  /** The staff member who recorded the request (the decide dialog shows the cool-off note when it is the deciding owner). */
  requestedBy: string;
  kind: PrivacyRequestKind;
  status: PrivacyRequestStatus;
  decision: PrivacyDecision | null;
  receivedAt: string;
  dueAt: string;
  decidedAt: string | null;
  cooloffUntil: string | null;
  executedAt: string | null;
  overdue: boolean;
}
