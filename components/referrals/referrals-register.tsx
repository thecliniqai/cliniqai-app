"use client";

import React, { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { FileText } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge, type BadgeColor } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataView } from "@/components/ui/data-view";
import type { DataColumn } from "@/components/ui/data-table";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogClose } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { FilterBar, type AppliedFilter } from "@/components/ui/filter-chip";
import { NativeSelect } from "@/components/ui/native-select";
import { Pagination } from "@/components/ui/pagination";
import { SearchField } from "@/components/ui/search-field";
import { Switch } from "@/components/ui/switch";
import { TabLinks } from "@/components/ui/tabs";
import { notify } from "@/components/ui/toast";
import { clinicDateText } from "@/lib/datetime";
import { formatCount } from "@/lib/datetime/format";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { encodeCursor } from "@/lib/pagination/keyset";
import { urlWith, type UrlFilterValues } from "@/lib/pagination/url-filters";
import { acknowledgeReferral, getReferralSignedUrl, setReferralDirectoryListing } from "@/features/referrals/actions";
import type { ConsentedHistorySnapshot, ReferralItem } from "@/features/referrals/types";
import {
  REFERRAL_FILTER_SPEC,
  REFERRAL_STATUSES,
  REFERRAL_STATUS_LABEL,
  REFERRAL_URGENCIES,
  REFERRAL_URGENCY_LABEL,
  REGISTER_PAGE_SIZE,
  type ReferralRow,
  type ReferralsPage,
} from "@/features/registers/schema";
import { CloseLoopModal } from "./close-loop-modal";

type Filters = UrlFilterValues<typeof REFERRAL_FILTER_SPEC>;
type Change = Partial<Record<keyof Filters & string, string | undefined>>;

export interface ReferralsRegisterProps {
  filters: Filters;
  pageNumber: number;
  data: ReferralsPage | null;
  error: string | null;
  /** consultations:edit: acknowledge an inbound referral, close the loop of an outbound one. */
  canEdit: boolean;
  /** clinic:manage: the referral directory opt-in (05 R-35). */
  canManageClinic: boolean;
  /** A role without consultations:view: referrals are clinical records; the register shows a notice instead of rows. */
  restricted?: boolean;
}

const STATUS_COLOR: Record<ReferralRow["status"], BadgeColor> = { sent: "warning", acknowledged: "primary", completed: "success", cancelled: "gray" };
const URGENCY_COLOR: Record<ReferralRow["urgency"], BadgeColor> = { routine: "gray", priority: "warning", urgent: "error" };

/** The v1 close-loop dialog reads a ReferralItem; it uses only these fields. */
function asReferralItem(r: ReferralRow): ReferralItem {
  return {
    id: r.id,
    patient: r.patient ? { full_name: r.patient.fullName, phone: r.patient.phone, uhid: null } : null,
    referred_to_name: r.referredToName,
    referred_to_specialty: r.referredToSpecialty,
    referred_to_facility: r.referredToFacility,
    reason_for_referral: r.reason,
  } as unknown as ReferralItem;
}

/**
 * The referrals register (V2-11 11-01, D-1, D-2; DESIGN §6.6, §6.7): outbound and inbound as route tabs (`?dir=`), the status, urgency and search
 * filters and the keyset cursor in the URL; one database read per page (`public.referrals_page`). Inbound rows show the sender clinic, never its patient
 * record; the consented history only when the patient consented. An owner lists or unlists the clinic in the referral directory here (R-35).
 */
export function ReferralsRegister({ filters, pageNumber, data, error, canEdit, canManageClinic, restricted = false }: ReferralsRegisterProps) {
  const router = useRouter();
  const pathname = usePathname();
  const timeZone = useClinicTimeZone();
  const [query, setQuery] = useState(filters.q ?? "");
  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [closing, setClosing] = useState<ReferralRow | null>(null);
  const [history, setHistory] = useState<ReferralRow | null>(null);
  const [listed, setListed] = useState<boolean | null>(null);
  const direction = data?.direction ?? filters.dir ?? "outbound";
  const outbound = direction === "outbound";
  const directoryListed = listed ?? data?.directoryListed ?? false;

  const go = (changes: Change) => {
    setAddOpen(false);
    router.push(`${pathname}${urlWith(REFERRAL_FILTER_SPEC, filters, changes)}`, { scroll: false });
  };
  const search = (q: string) => {
    const next = q.trim();
    if (next === (filters.q ?? "")) return;
    router.replace(`${pathname}${urlWith(REFERRAL_FILTER_SPEC, filters, { q: next || undefined })}`, { scroll: false });
  };
  const hrefFor = (target: number) => {
    if (!data) return pathname;
    const cursor = target > pageNumber ? data.nextCursor : data.prevCursor;
    if (target <= 1 || !cursor) return `${pathname}${urlWith(REFERRAL_FILTER_SPEC, filters)}`;
    return `${pathname}${urlWith(REFERRAL_FILTER_SPEC, filters, {}, { cursor: encodeCursor(cursor), page: String(target) })}`;
  };

  const openLetter = async (id: string) => {
    setBusy(`letter-${id}`);
    try {
      const res = await getReferralSignedUrl(id);
      if (res.success && res.signedUrl) window.open(res.signedUrl, "_blank", "noopener,noreferrer");
      else notify.error(res.error || "The referral letter could not be opened.");
    } catch {
      notify.error("The referral letter could not be opened.");
    } finally {
      setBusy(null);
    }
  };
  const acknowledge = async (id: string) => {
    setBusy(`ack-${id}`);
    try {
      const res = await acknowledgeReferral(id);
      if (res.success) {
        notify.success("Referral acknowledged");
        router.refresh();
      } else notify.error(res.error || "The referral could not be acknowledged.");
    } catch {
      notify.error("The referral could not be acknowledged.");
    } finally {
      setBusy(null);
    }
  };
  const toggleDirectory = async (next: boolean) => {
    setBusy("directory");
    try {
      const res = await setReferralDirectoryListing(next);
      if (res.success) {
        setListed(res.listed ?? next);
        notify.success(next ? "The clinic is listed in the referral directory" : "The clinic is no longer listed");
      } else notify.error(res.error || "The directory setting could not be saved.");
    } catch {
      notify.error("The directory setting could not be saved.");
    } finally {
      setBusy(null);
    }
  };

  const applied: AppliedFilter[] = [];
  if (filters.status) applied.push({ id: "status", label: "Status", value: REFERRAL_STATUS_LABEL[filters.status] });
  if (filters.urgency) applied.push({ id: "urgency", label: "Urgency", value: REFERRAL_URGENCY_LABEL[filters.urgency] });

  const columns: DataColumn<ReferralRow>[] = [
    {
      id: "patient",
      header: "Patient",
      list: "title",
      cell: (r) =>
        r.patient ? (
          <div className="min-w-0">
            <Link href={`/patients/${r.patient.id}`} prefetch={false} className="font-medium text-fg underline-offset-2 hover:underline">
              {r.patient.fullName}
            </Link>
            <p className="text-caption text-fg-muted">{[r.patient.age !== null ? `${r.patient.age}y` : null, r.patient.sex, r.patient.phone].filter(Boolean).join(" · ")}</p>
          </div>
        ) : (
          <span className="font-medium text-fg">Referred patient</span>
        ),
    },
    {
      id: "status",
      header: "Status",
      list: "status",
      cell: (r) => (
        <Badge color={STATUS_COLOR[r.status]} size="sm">
          {REFERRAL_STATUS_LABEL[r.status]}
        </Badge>
      ),
    },
    {
      id: "party",
      header: outbound ? "Referred to" : "From clinic",
      cell: (r) =>
        outbound ? (
          <div>
            <p className="font-medium text-fg">{r.referredToName}</p>
            <p className="text-caption text-fg-muted">{[r.referredToSpecialty, r.referredToFacility].filter(Boolean).join(" · ") || "External specialist"}</p>
          </div>
        ) : (
          <div>
            <p className="font-medium text-fg">{r.clinic?.name ?? "Partner clinic"}</p>
            {r.clinic?.phone ? <p className="text-caption text-fg-muted">{r.clinic.phone}</p> : null}
          </div>
        ),
    },
    {
      id: "reason",
      header: "Reason",
      cell: (r) => (
        <div className="max-w-xs" data-referral-row={r.id}>
          <p className="line-clamp-1 text-fg">{r.reason}</p>
          {r.provisionalDiagnosis ? <p className="line-clamp-1 text-caption text-fg-muted">Provisional: {r.provisionalDiagnosis}</p> : null}
          {r.status === "completed" && r.closureNotes ? <p className="line-clamp-1 text-caption text-success-fg">Returned: {r.closureNotes}</p> : null}
        </div>
      ),
    },
    {
      id: "urgency",
      header: "Urgency",
      cell: (r) => (
        <Badge color={URGENCY_COLOR[r.urgency]} size="sm">
          {REFERRAL_URGENCY_LABEL[r.urgency]}
        </Badge>
      ),
    },
    { id: "sent", header: "Sent", cell: (r) => <span className="whitespace-nowrap text-fg-muted">{clinicDateText(r.at, timeZone)}</span> },
  ];

  const actions = (r: ReferralRow) => (
    <span className="inline-flex items-center gap-1">
      <Button
        variant="ghost"
        size="sm"
        disabled={busy === `letter-${r.id}`}
        onClick={() => openLetter(r.id)}
        startIcon={<FileText aria-hidden="true" className="size-4" />}
        aria-label={`Open the referral letter to ${r.referredToName}`}
      >
        <span className="hidden sm:inline">Letter</span>
      </Button>
      {outbound && canEdit && (r.status === "sent" || r.status === "acknowledged") && (
        <Button variant="secondary" size="sm" onClick={() => setClosing(r)}>
          Close loop
        </Button>
      )}
      {!outbound && canEdit && r.status === "sent" && (
        <Button variant="secondary" size="sm" disabled={busy === `ack-${r.id}`} onClick={() => acknowledge(r.id)}>
          Acknowledge
        </Button>
      )}
      {!outbound && r.consented && r.history !== null && (
        <Button variant="ghost" size="sm" onClick={() => setHistory(r)}>
          History
        </Button>
      )}
    </span>
  );

  const countText = (n: number, capped: boolean) => (capped ? "1,000+" : formatCount(n));
  const tabHref = (dir: "outbound" | "inbound") => `${pathname}${urlWith(REFERRAL_FILTER_SPEC, {}, { dir: dir === "outbound" ? undefined : dir })}`;

  if (restricted) {
    return (
      <div className="space-y-4" data-referrals-register="">
        <h1 className="text-title-2 font-semibold text-fg">Referrals</h1>
        <EmptyState
          title="Referrals are clinical records"
          description="Doctors and nurses see the clinic's referrals here. Ask a doctor for a patient's referral letter."
          headingLevel={2}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4" data-referrals-register="">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-title-2 font-semibold text-fg">Referrals</h1>
          <p className="text-body-sm text-fg-muted">Specialist referrals sent from this clinic and referrals received from partner clinics.</p>
        </div>
        {canManageClinic && data && (
          <Switch
            checked={directoryListed}
            disabled={busy === "directory"}
            onCheckedChange={(next) => toggleDirectory(next)}
            label="List this clinic in the referral directory"
            data-referral-directory=""
          />
        )}
      </div>

      <TabLinks
        label="Referral direction"
        items={[
          { href: tabHref("outbound"), current: outbound, label: `Sent${data ? ` (${countText(data.counts.outbound, data.counts.outboundCapped)})` : ""}` },
          { href: tabHref("inbound"), current: !outbound, label: `Received${data ? ` (${countText(data.counts.inbound, data.counts.inboundCapped)})` : ""}` },
        ]}
      />

      <div className="flex flex-col gap-2 md:flex-row md:items-start">
        <SearchField
          value={query}
          onValueChange={setQuery}
          onSearch={search}
          placeholder={outbound ? "Search patient, specialist or facility" : "Search specialist or facility"}
          aria-label="Search referrals"
          wrapperClassName="md:max-w-sm"
        />
        <FilterBar
          label="Referral filters"
          filters={applied}
          onRemove={(id) => go({ [id]: undefined })}
          onClearAll={() => {
            setQuery("");
            router.push(`${pathname}${urlWith(REFERRAL_FILTER_SPEC, { dir: filters.dir })}`, { scroll: false });
          }}
          addFilter={<AddFilterForm key={`${filters.status ?? ""}|${filters.urgency ?? ""}`} filters={filters} onApply={go} />}
          addFilterOpen={addOpen}
          onAddFilterOpenChange={setAddOpen}
        />
      </div>

      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}

      {data && (
        <>
          <DataView
            label={outbound ? "Referrals sent" : "Referrals received"}
            columns={columns}
            rows={data.rows}
            rowKey={(r) => r.id}
            actions={actions}
            empty={
              <EmptyState
                title={applied.length > 0 || filters.q ? "No referrals match" : outbound ? "No referrals sent yet" : "No referrals received yet"}
                description={outbound ? "Refer a patient from the consultation or the patient record." : "Referrals from partner clinics appear here."}
                headingLevel={3}
              />
            }
          />
          {data.total > 0 && (
            <Pagination
              page={pageNumber}
              pageSize={REGISTER_PAGE_SIZE}
              total={data.total}
              totalCapped={data.totalCapped}
              hasPrevious={data.prevCursor !== null}
              hasNext={data.nextCursor !== null}
              hrefFor={hrefFor}
              label="Referral pages"
            />
          )}
        </>
      )}

      {closing && (
        <CloseLoopModal
          referral={asReferralItem(closing)}
          isOpen
          onClose={() => setClosing(null)}
          onSuccess={() => {
            setClosing(null);
            router.refresh();
          }}
        />
      )}

      <Dialog open={history !== null} onOpenChange={(open) => !open && setHistory(null)}>
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle>Consented clinical history</DialogTitle>
            <DialogDescription>Shared by {history?.clinic?.name ?? "the referring clinic"} with the patient&apos;s consent.</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <HistoryList snapshot={history?.history as ConsentedHistorySnapshot | null | undefined} />
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="secondary">Close</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function HistoryList({ snapshot }: { snapshot: ConsentedHistorySnapshot | null | undefined }) {
  const encounters = snapshot?.encounters ?? [];
  if (encounters.length === 0) return <p className="text-body-sm text-fg-muted">No earlier visits were shared with this referral.</p>;
  return (
    <ol className="space-y-3">
      {encounters.map((enc, i) => {
        const vitals = enc.vitals as { systolic?: number | string; diastolic?: number | string; pulse?: number | string; temperature?: number | string } | null;
        return (
          <li key={enc.visit_id || i} className="space-y-1 rounded-md border border-border bg-surface-soft p-3 text-body-sm">
            <p className="font-semibold text-fg">Visit of {enc.visit_date}</p>
            {enc.diagnoses && enc.diagnoses.length > 0 ? <p>Diagnoses: {enc.diagnoses.join(", ")}</p> : null}
            {vitals ? (
              <p className="text-fg-muted">
                {[vitals.systolic ? `BP ${vitals.systolic}/${vitals.diastolic}` : null, vitals.pulse ? `Pulse ${vitals.pulse}` : null, vitals.temperature ? `Temp ${vitals.temperature}°F` : null]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            ) : null}
            {enc.medications && enc.medications.length > 0 ? <p>Medicines: {enc.medications.map((m) => `${m.medicine_name} (${m.dosage})`).join(", ")}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}

function AddFilterForm({ filters, onApply }: { filters: Filters; onApply: (next: Change) => void }) {
  const [status, setStatus] = useState(filters.status ?? "");
  const [urgency, setUrgency] = useState(filters.urgency ?? "");
  return (
    <form
      className="grid w-64 max-w-full gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onApply({ status: status || undefined, urgency: urgency || undefined });
      }}
    >
      <Field label="Status" htmlFor="referrals-status">
        <NativeSelect id="referrals-status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          {REFERRAL_STATUSES.map((s) => (
            <option key={s} value={s}>
              {REFERRAL_STATUS_LABEL[s]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Urgency" htmlFor="referrals-urgency">
        <NativeSelect id="referrals-urgency" value={urgency} onChange={(e) => setUrgency(e.target.value)}>
          <option value="">Any urgency</option>
          {REFERRAL_URGENCIES.map((u) => (
            <option key={u} value={u}>
              {REFERRAL_URGENCY_LABEL[u]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Button type="submit" size="sm" requiresNetwork={false}>
        Apply filters
      </Button>
    </form>
  );
}
