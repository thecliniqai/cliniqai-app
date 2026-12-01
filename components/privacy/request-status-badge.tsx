import React from "react";
import { Badge, type BadgeColor } from "@/components/ui/badge";
import { STATUS_LABELS, type PrivacyRequestStatus } from "@/features/privacy/schema";

const STATUS_COLOR: Record<PrivacyRequestStatus, BadgeColor> = {
  received: "info",
  scheduled: "warning",
  executed: "success",
  withdrawn: "gray",
  rejected: "gray",
};

/** A privacy request's status as text in a badge (the colour is never the only signal: the label says it). */
export function RequestStatusBadge({ status }: { status: PrivacyRequestStatus }) {
  return (
    <Badge color={STATUS_COLOR[status]} size="sm">
      {STATUS_LABELS[status]}
    </Badge>
  );
}

/** "Overdue": a received request past its 30-day due date (D-9). */
export function OverdueBadge() {
  return (
    <Badge color="error" size="sm">
      Overdue
    </Badge>
  );
}
