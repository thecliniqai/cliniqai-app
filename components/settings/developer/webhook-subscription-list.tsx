"use client";

import React, { useState } from "react";
import {
  Webhook,
  Plus,
  Lock,
  KeyRound,
  RefreshCw,
  FileText,
  Trash2,
} from "lucide-react";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { WebhookSubscriptionItem } from "@/features/webhooks/actions";
import { clinicDateTimeText } from "@/lib/datetime/format";
import { useClinicTimeZone } from "@/lib/datetime/client";

export interface WebhookSubscriptionListProps {
  subscriptions: WebhookSubscriptionItem[];
  onAddEndpoint: () => void;
  onDeleteSubscription: (sub: WebhookSubscriptionItem) => void;
  onViewLogs: (sub: WebhookSubscriptionItem) => void;
  /** V2-04 04-03b (R-26): the ping is queued, never sent from the request; the result appears in the delivery logs. */
  onTestPing: (subId: string) => Promise<{ success: boolean; queued?: boolean; error?: string }>;
  /** 12A-05 (D-16): a new signing secret, shown once by the caller; the old one stays valid for 24 h. */
  onRotateSecret: (sub: WebhookSubscriptionItem) => void;
  rotatingId?: string | null;
}

export function WebhookSubscriptionList({
  subscriptions,
  onAddEndpoint,
  onDeleteSubscription,
  onViewLogs,
  onTestPing,
  onRotateSecret,
  rotatingId = null,
}: WebhookSubscriptionListProps) {
  const timeZone = useClinicTimeZone();
  const [pingingId, setPingingId] = useState<string | null>(null);
  const [pingResults, setPingResults] = useState<Record<string, { queued: boolean; error?: string }>>({});

  const handlePing = async (id: string) => {
    setPingingId(id);
    try {
      const res = await onTestPing(id);
      setPingResults((prev) => ({
        ...prev,
        [id]: { queued: res.success && res.queued === true, error: res.success ? undefined : res.error },
      }));
    } finally {
      setPingingId(null);
    }
  };

  return (
    <div id="webhook-subscriptions" className="rounded-xl border border-border bg-surface shadow-theme-xs overflow-hidden">
      {/* Header */}
      <div className="p-6 border-b border-border flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-accent-subtle text-accent flex items-center justify-center shrink-0">
              <Webhook className="w-4 h-4" />
            </div>
            <h2 className="text-xl font-semibold text-fg tracking-tight">
              Webhook Subscriptions
            </h2>
          </div>
          <p className="text-sm text-fg-muted mt-1">
            Receive real-time signed HTTP POST payloads when clinical lifecycle events occur.
          </p>
        </div>

        <Button
          onClick={onAddEndpoint}
          variant="secondary"
          size="md"
          className="shrink-0 font-medium"
          startIcon={<Plus className="w-4 h-4" />}
        >
          Add Webhook Endpoint
        </Button>
      </div>

      {/* Body */}
      {subscriptions.length === 0 ? (
        <EmptyState
          icon={<Webhook className="w-6 h-6 text-fg-subtle" />}
          title="No Webhook Subscriptions"
          description="Subscribe an HTTPS endpoint to receive real-time notifications for appointment bookings, completed visits, and documents."
          action={
            <Button
              onClick={onAddEndpoint}
              variant="secondary"
              size="md"
              startIcon={<Plus className="w-4 h-4" />}
            >
              Add Webhook Endpoint
            </Button>
          }
        />
      ) : (
        <TableContainer className="rounded-none border-0 shadow-none">
          <Table>
            <TableHeader className="bg-sunken/60">
              <TableRow>
                <TableHead className="text-xs font-semibold text-fg-secondary">Endpoint URL</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Subscribed Events</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Signing Secret</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary">Status</TableHead>
                <TableHead className="text-xs font-semibold text-fg-secondary text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {subscriptions.map((sub) => {
                const isRotating = rotatingId === sub.id;
                const isPinging = pingingId === sub.id;
                const pingResult = pingResults[sub.id];

                return (
                  <React.Fragment key={sub.id}>
                  {/* The separator between subscriptions is drawn by the status row below (empty and 0 px high until a ping). */}
                  <TableRow className="border-b-0">
                    {/* Endpoint URL with Lock Icon */}
                    <TableCell className="max-w-xs">
                      <div className="flex items-center gap-2">
                        <Lock className="w-3.5 h-3.5 text-success-fg shrink-0" />
                        <span
                          className="font-medium text-sm text-fg truncate"
                          title={sub.endpointUrl}
                        >
                          {sub.endpointUrl}
                        </span>
                      </div>
                    </TableCell>

                    {/* Event Pills */}
                    <TableCell>
                      <div className="flex flex-wrap gap-1 max-w-sm">
                        {sub.eventTypes.map((evt) => (
                          <span
                            key={evt}
                            className="inline-block px-2 py-0.5 text-caption font-mono font-medium rounded bg-surface-muted text-fg-secondary border border-border"
                          >
                            {evt}
                          </span>
                        ))}
                      </div>
                    </TableCell>

                    {/* Signing secret (12A-05, D-16): masked to its last four characters; shown in full only at create and rotate. */}
                    <TableCell>
                      <div className="flex flex-col gap-1">
                        <span
                          data-testid="webhook-secret-last4"
                          className="font-mono text-xs tabular-nums text-fg-secondary bg-surface-soft px-2 py-1 rounded border border-border w-fit"
                        >
                          whsec_…{sub.secretLast4}
                        </span>
                        {sub.previousSecretValidUntil ? (
                          <span className="text-xs text-fg-secondary">
                            Previous secret valid until{" "}
                            {clinicDateTimeText(sub.previousSecretValidUntil, timeZone)}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>

                    {/* Status */}
                    <TableCell>
                      {sub.isActive ? (
                        <Badge color="success" size="sm">
                          Active
                        </Badge>
                      ) : (
                        <Badge color="gray" size="sm">
                          Inactive
                        </Badge>
                      )}
                    </TableCell>

                    {/* Actions */}
                    <TableCell className="text-right">
                      <div className="flex items-center justify-end gap-2">
                        {/* Ping button (04-03b, R-26: the ping is queued; its status line is the row below) */}
                        <button
                          onClick={() => handlePing(sub.id)}
                          disabled={isPinging}
                          className="inline-flex items-center gap-1 text-xs font-medium text-fg-secondary hover:text-fg bg-surface-muted hover:bg-border px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                          aria-label={`Send test ping to ${sub.endpointUrl}`}
                          aria-describedby={`ping-status-${sub.id}`}
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${isPinging ? "animate-spin text-accent" : ""}`} />
                          <span>{isPinging ? "Queuing..." : "Send Test Ping"}</span>
                        </button>

                        {/* Rotate the signing secret */}
                        <button
                          onClick={() => onRotateSecret(sub)}
                          disabled={isRotating}
                          className="inline-flex items-center gap-1 text-xs font-medium text-fg-secondary hover:text-fg bg-surface-muted hover:bg-border px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                          aria-label={`Rotate the signing secret of ${sub.endpointUrl}`}
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>{isRotating ? "Rotating..." : "Rotate secret"}</span>
                        </button>

                        {/* View Logs button */}
                        <button
                          onClick={() => onViewLogs(sub)}
                          className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:bg-accent-subtle px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer"
                          aria-label="View delivery logs"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>View Logs</span>
                        </button>

                        {/* Delete button */}
                        <button
                          onClick={() => onDeleteSubscription(sub)}
                          className="p-1.5 text-danger-fg hover:bg-danger-bg rounded-lg transition-colors cursor-pointer"
                          aria-label="Delete webhook subscription"
                          title="Delete Webhook"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </TableCell>
                  </TableRow>
                  {/* Test ping status line: a polite live region, rendered before any result so the change is announced;
                      it takes no space until there is something to say. */}
                  <tr className="border-b border-border-subtle last:border-b-0">
                    <td colSpan={5} className={pingResult ? "px-4 pb-3 pt-0 text-left" : "p-0"}>
                      <p
                        id={`ping-status-${sub.id}`}
                        role="status"
                        aria-live="polite"
                        className={`max-w-[17rem] text-xs leading-snug sm:max-w-none ${pingResult ? "" : "sr-only"} ${
                          pingResult?.queued ? "text-fg-secondary" : "text-danger-fg"
                        }`}
                      >
                        {pingResult
                          ? pingResult.queued
                            ? "Test ping queued. The result appears in Delivery logs within about a minute."
                            : pingResult.error || "Test ping could not be queued."
                          : null}
                      </p>
                    </td>
                  </tr>
                  </React.Fragment>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </div>
  );
}
