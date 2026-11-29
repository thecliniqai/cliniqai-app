export const ALLOWED_WEBHOOK_EVENTS = [
  "appointment.booked",
  "appointment.cancelled",
  "appointment.rescheduled",
  "visit.completed",
  "lab_result.ready",
  "prescription.issued",
] as const;

export type AllowedWebhookEvent = (typeof ALLOWED_WEBHOOK_EVENTS)[number];

/**
 * A webhook subscription as every list and detail shows it (D-16, P2-09): never the signing secret, only its last four
 * characters (`whsec_…abcd`). The secret itself is returned once, by the create and the rotate calls.
 */
export interface WebhookSubscriptionItem {
  id: string;
  endpointUrl: string;
  eventTypes: string[];
  secretLast4: string;
  /** While a rotated-out secret is still accepted (24 h after a rotation), when it stops; else null. */
  previousSecretValidUntil: string | null;
  isActive: boolean;
  createdAt: string;
}

/** The columns a member may read (the `signing_secret` column grant is revoked from `authenticated`, migration 000163). */
export const WEBHOOK_LIST_COLUMNS = "id, endpoint_url, event_types, secret_last4, previous_secret_expires_at, is_active, created_at";

export interface WebhookDeliveryLogItem {
  id: string;
  subscriptionId: string;
  eventType: string;
  payload: string;
  status: "pending" | "processing" | "delivered" | "failed";
  retryCount: number;
  maxRetries: number;
  responseStatus: number | null;
  durationMs: number | null;
  deliveredAt: string | null;
  createdAt: string;
}
