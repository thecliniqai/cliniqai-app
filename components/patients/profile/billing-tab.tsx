"use client";

import React, { useState } from "react";
import dynamic from "next/dynamic";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataView } from "@/components/ui/data-view";
import type { DataColumn } from "@/components/ui/data-table";
import { EmptyState } from "@/components/ui/empty-state";
import type { PatientInvoiceRow } from "@/features/patients/profile-schema";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { formatINR } from "@/lib/money";
import { hasPerm } from "@/lib/permissions";
import { useProfile } from "./profile-context";

const InvoiceSheet = dynamic(() => import("@/components/billing/invoice-sheet").then((m) => m.InvoiceSheet), { ssr: false });

const STATUS_LABEL: Record<string, string> = { issued: "Issued", paid: "Paid", partially_paid: "Part paid", cancelled: "Cancelled", void: "Void", draft: "Draft" };

/**
 * The record's Billing tab (V2-11 11-02): the patient's bills (billing:view, newest first, at most 50) from one read; a bill opens the V2-10 invoice sheet
 * (its own read, its own correction commands).
 */
export function BillingTab({ rows, error }: { rows: PatientInvoiceRow[] | null; error: string | null }) {
  const { profile, roles, tenantId } = useProfile();
  const timeZone = useClinicTimeZone();
  const [open, setOpen] = useState<string | null>(null);

  const columns: DataColumn<PatientInvoiceRow>[] = [
    { id: "number", header: "Bill", list: "title", cell: (r) => <span className="font-medium tabular-nums">{r.number}</span> },
    { id: "date", header: "Date", cell: (r) => <span className="whitespace-nowrap text-fg-muted">{clinicDateText(r.createdAt, timeZone)}</span> },
    { id: "total", header: "Total", cell: (r) => <span className="tabular-nums">{formatINR(r.totalPaise)}</span> },
    {
      id: "status",
      header: "Status",
      list: "status",
      cell: (r) =>
        r.balancePaise > 0 ? (
          <Badge color="warning" size="sm">
            Due {formatINR(r.balancePaise)}
          </Badge>
        ) : (
          <Badge color="gray" size="sm">
            {STATUS_LABEL[r.status] ?? r.status}
          </Badge>
        ),
    },
    {
      id: "open",
      header: "Actions",
      cell: (r) => (
        <Button variant="secondary" size="sm" onClick={() => setOpen(r.id)} requiresNetwork={false}>
          Open<span className="sr-only"> bill {r.number}</span>
        </Button>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4" data-profile-billing="">
      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}
      {rows && (
        <DataView
          label="Bills"
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id}
          empty={<EmptyState title="No bills yet" description="Bills made for this patient's visits appear here." headingLevel={2} />}
        />
      )}
      <InvoiceSheet
        tenantId={tenantId}
        invoiceId={open}
        title={profile.patient.fullName}
        onOpenChange={(o) => !o && setOpen(null)}
        canCollect={hasPerm(roles, "billing:collect")}
        canRefund={hasPerm(roles, "billing:refund")}
      />
    </div>
  );
}
