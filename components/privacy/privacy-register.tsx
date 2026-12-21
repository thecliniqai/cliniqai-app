"use client";

import React, { useState } from "react";
import Link from "next/link";
import { buttonClassName, Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Pagination } from "@/components/ui/pagination";
import { KIND_LABELS, REGISTER_PAGE_SIZE, type PrivacyRequestRow, type RegisterFilter } from "@/features/privacy/schema";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { formatCount } from "@/lib/datetime/format";
import { cn } from "@/lib/utils";
import { DecideRequestDialog, type DecidableRequest } from "./decide-request-dialog";
import { OverdueBadge, RequestStatusBadge } from "./request-status-badge";
import { WithdrawRequestButton } from "./withdraw-request-button";

const VIEWS: ReadonlyArray<{ value: RegisterFilter["view"]; label: string }> = [
  { value: "open", label: "Open" },
  { value: "overdue", label: "Overdue" },
  { value: "decided", label: "Decided" },
  { value: "all", label: "All" },
];

const EMPTY_TEXT: Record<RegisterFilter["view"], string> = {
  open: "No privacy request is waiting for a decision.",
  overdue: "No request is past its due date.",
  decided: "No request has been decided yet.",
  all: "No privacy request has been recorded.",
};

export interface PrivacyRegisterProps {
  rows: PrivacyRequestRow[];
  total: number;
  overdue: number;
  filter: RegisterFilter;
  isOwner: boolean;
  currentUserId: string;
}

const hrefFor = (view: RegisterFilter["view"], page = 1) => (page > 1 ? `/settings/privacy?view=${view}&page=${page}` : `/settings/privacy?view=${view}`);

/**
 * The clinic's privacy request register (V2-13 13-02; P1-11, D-9): one page of requests read on the server from the URL (`?view=&page=`), the count of
 * overdue requests (received and past the 30-day due date) and, for the owner, Decide on a received request and Withdraw on a scheduled erasure.
 * One list at every width (no hidden duplicate), so each row and its controls exist once.
 */
export function PrivacyRegister({ rows, total, overdue, filter, isOwner, currentUserId }: PrivacyRegisterProps) {
  const timeZone = useClinicTimeZone();
  const [deciding, setDeciding] = useState<DecidableRequest | null>(null);

  return (
    <section aria-labelledby="privacy-register-title" className="flex flex-col gap-4" data-testid="privacy-register">
      <div className="flex flex-col gap-1">
        <h2 id="privacy-register-title" className="text-title-3 font-semibold">
          Requests
        </h2>
        <p className="text-body-sm text-fg-muted">
          Requests from patients to see, correct or erase their data, grievances and consent withdrawals. Each is due 30 days after it was received.
        </p>
      </div>

      <p className={cn("text-body font-semibold", overdue > 0 ? "text-danger-fg" : "text-fg-secondary")}>
        <span data-testid="privacy-overdue-count">{formatCount(overdue)}</span> overdue
      </p>

      <nav aria-label="Request views" className="flex flex-wrap gap-2">
        {VIEWS.map((v) => {
          const active = v.value === filter.view;
          return (
            <Link
              key={v.value}
              href={hrefFor(v.value)}
              scroll={false}
              aria-current={active ? "page" : undefined}
              className={buttonClassName({ variant: active ? "soft" : "ghost", size: "sm" })}
            >
              {v.label}
            </Link>
          );
        })}
      </nav>

      {rows.length === 0 ? (
        <EmptyState title="No requests" description={EMPTY_TEXT[filter.view]} headingLevel={3} />
      ) : (
        <ul aria-label="Privacy requests" className="flex flex-col divide-y divide-border rounded-md border border-border bg-surface">
          {rows.map((row) => (
            <li
              key={row.id}
              data-testid={`privacy-row-${row.id}`}
              className="flex min-w-0 flex-col gap-2 px-3.5 py-3 lg:flex-row lg:items-center lg:gap-4"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Link href={`/patients/${row.patientId}`} className="min-w-0 truncate text-body font-semibold text-accent-fg underline-offset-2 hover:underline">
                    {row.patientName ?? "Patient record"}
                  </Link>
                  <RequestStatusBadge status={row.status} />
                  {row.overdue && <OverdueBadge />}
                </div>
                <p className="text-body-sm text-fg-secondary">
                  {KIND_LABELS[row.kind]} · Received {clinicDateText(row.receivedAt, timeZone)} · Due {clinicDateText(row.dueAt, timeZone)}
                </p>
              </div>
              {isOwner && (row.status === "received" || row.status === "scheduled") && (
                <div className="flex shrink-0 flex-wrap items-start gap-2">
                  {row.status === "received" && (
                    <Button
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={() => setDeciding({ id: row.id, kind: row.kind, requestedBy: row.requestedBy })}
                      data-testid={`privacy-decide-${row.id}`}
                    >
                      Decide
                    </Button>
                  )}
                  {row.status === "scheduled" && <WithdrawRequestButton requestId={row.id} scheduled />}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {total > 0 && (
        <Pagination page={filter.page} pageSize={REGISTER_PAGE_SIZE} total={total} hrefFor={(p) => hrefFor(filter.view, p)} label="Request pages" />
      )}

      {isOwner && <DecideRequestDialog request={deciding} currentUserId={currentUserId} onOpenChange={(open) => !open && setDeciding(null)} />}
    </section>
  );
}
