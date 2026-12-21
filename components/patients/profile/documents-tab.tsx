"use client";

import React, { useState } from "react";
import { usePathname } from "next/navigation";
import { ExternalLink, Link2 } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DateField } from "@/components/ui/date-field";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { FileDrop, type FileDropResult } from "@/components/ui/file-drop";
import { Pagination } from "@/components/ui/pagination";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/components/ui/toast";
import { generateDocumentShareToken, getDocumentSignedUrl, uploadLabDocument } from "@/features/labs/actions";
import { LAB_ACCEPTED_MIME_TYPES, LAB_MAX_FILE_LABEL, labClientFileRefusal } from "@/features/labs/utils";
import { voidPatientDocumentAction } from "@/features/patients/profile-actions";
import {
  DOCUMENTS_PAGE_SIZE,
  DOCUMENT_TYPE_LABEL,
  VOID_REASON_MAX,
  VOID_REASON_MIN,
  type DocumentsPage,
  type PatientDocumentRow,
} from "@/features/patients/profile-schema";
import { clinicDateText } from "@/lib/datetime";
import { useClinicTimeZone } from "@/lib/datetime/client";
import { prepareImageForUpload } from "@/lib/files/compress-image";
import { encodeCursor } from "@/lib/pagination/keyset";
import { hasPerm } from "@/lib/permissions";
import { noteAppError } from "@/lib/pwa/skew";
import { useConfirmedCommand } from "@/lib/query/mutations";
import { useProfile } from "./profile-context";

function titleFromFilename(name: string): string {
  return name.replace(/\.[^/.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 200) || "Document";
}

function sizeText(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * The record's Documents tab (V2-11 11-02, D-5; P1-24 "Documents", PO-5): one keyset page of the patient's documents (`public.patient_documents_page`,
 * labs:view), upload through the existing FileDrop with the FT-04 photo compression, view (a 5-minute signed link), share link, and void with a reason
 * (`void_patient_document`, labs:edit, confirm class): a voided document stays listed, struck, with when, who and why; its share links stop.
 */
export function DocumentsTab({ pageNumber, data, error }: { pageNumber: number; data: DocumentsPage | null; error: string | null }) {
  const pathname = usePathname();
  const { profile, roles, update } = useProfile();
  const patientId = profile.patient.id;
  const canEdit = hasPerm(roles, "labs:edit") && !profile.patient.erased;
  const [rows, setRows] = useState<PatientDocumentRow[]>(data?.rows ?? []);
  const [voiding, setVoiding] = useState<PatientDocumentRow | null>(null);
  // V2-11 11-07 (review I M-2): the details staff set before the file goes (as the v1 upload did): title (else the file name), type,
  // report date (else the clinic's today, server-side), abnormal, notes. Kept until an upload succeeds, then cleared.
  const [details, setDetails] = useState<UploadDetails>(EMPTY_DETAILS);

  const upload = async (file: File, requestId: string): Promise<FileDropResult> => {
    const form = new FormData();
    form.set("client_request_id", requestId);
    form.set("file", file);
    form.set("patient_id", patientId);
    form.set("title", details.title.trim().slice(0, 200) || titleFromFilename(file.name));
    form.set("document_type", details.documentType);
    form.set("is_abnormal", details.isAbnormal ? "true" : "false");
    if (details.reportDate) form.set("report_date", details.reportDate);
    if (details.notes.trim()) form.set("notes", details.notes.trim().slice(0, 2000));
    const res = await uploadLabDocument(form);
    if (!res.success) return { ok: false, error: res.error };
    setDetails(EMPTY_DETAILS);
    const d = res.document;
    // The stored row is applied to the list and the tab's count (the answer, no re-read). A replay of the same file returns the same row.
    setRows((current) =>
      current.some((r) => r.id === d.id)
        ? current
        : [
            {
              id: d.id,
              title: d.title,
              documentType: d.document_type,
              reportDate: d.report_date,
              createdAt: d.created_at,
              mimeType: d.mime_type,
              sizeBytes: d.file_size_bytes,
              isAbnormal: d.is_abnormal,
              notes: d.notes,
              uploadedByName: null,
              voided: null,
            },
            ...current,
          ],
    );
    update((p) => ({ ...p, counts: { ...p.counts, documents: (p.counts.documents ?? 0) + 1 } }));
    return { ok: true };
  };

  const hrefFor = (target: number) => {
    if (!data) return pathname;
    const cursor = target > pageNumber ? data.nextCursor : data.prevCursor;
    if (target <= 1 || !cursor) return pathname;
    return `${pathname}?cursor=${encodeCursor(cursor)}&page=${target}`;
  };

  return (
    <div className="flex flex-col gap-4" data-profile-documents="">
      {canEdit && <UploadDetailsFields details={details} onChange={setDetails} />}
      {canEdit && (
        <FileDrop
          label="Upload document"
          accept={LAB_ACCEPTED_MIME_TYPES}
          limitsText={`PDF, JPEG, PNG or WEBP. Photos are made smaller before they are sent; other files up to ${LAB_MAX_FILE_LABEL}.`}
          refuse={labClientFileRefusal}
          prepare={prepareImageForUpload}
          onUpload={upload}
        />
      )}
      {error && (
        <Alert tone="danger" live="alert">
          {error}
        </Alert>
      )}
      {data && (
        <>
          {rows.length === 0 ? (
            <EmptyState title="No documents yet" description="Reports, scans and other documents of this patient appear here." headingLevel={2} />
          ) : (
            <ul className="flex flex-col gap-2" aria-label="Documents">
              {rows.map((doc) => (
                <DocumentItem key={doc.id} doc={doc} canVoid={canEdit} onVoid={() => setVoiding(doc)} />
              ))}
            </ul>
          )}
          {data.total > DOCUMENTS_PAGE_SIZE && (
            <Pagination
              page={pageNumber}
              pageSize={DOCUMENTS_PAGE_SIZE}
              total={data.total}
              totalCapped={data.totalCapped}
              hasPrevious={data.prevCursor !== null}
              hasNext={data.nextCursor !== null}
              hrefFor={hrefFor}
              label="Document pages"
            />
          )}
        </>
      )}
      <VoidDialog
        doc={voiding}
        onOpenChange={(open) => !open && setVoiding(null)}
        onVoided={(id, voided) => {
          setRows((current) => current.map((r) => (r.id === id ? { ...r, voided } : r)));
          setVoiding(null);
        }}
      />
    </div>
  );
}

interface UploadDetails {
  title: string;
  documentType: string;
  reportDate: string | null;
  isAbnormal: boolean;
  notes: string;
}

const EMPTY_DETAILS: UploadDetails = { title: "", documentType: "lab_report", reportDate: null, isAbnormal: false, notes: "" };

function UploadDetailsFields({ details, onChange }: { details: UploadDetails; onChange: (next: UploadDetails) => void }) {
  const set = (patch: Partial<UploadDetails>) => onChange({ ...details, ...patch });
  return (
    <fieldset className="flex flex-col gap-3 rounded-lg border border-border bg-surface p-3" data-upload-details="">
      <legend className="px-1 text-body-sm font-medium text-fg">Document details</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Title" htmlFor="upload-title" hint="Leave empty to use the file name.">
          <Input id="upload-title" value={details.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} />
        </Field>
        <Field label="Type" htmlFor="upload-type">
          <NativeSelect id="upload-type" value={details.documentType} onChange={(e) => set({ documentType: e.target.value })}>
            {Object.entries(DOCUMENT_TYPE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Report date" htmlFor="upload-report-date" hint="Leave empty for today.">
          <DateField id="upload-report-date" value={details.reportDate} onValueChange={(ymd) => set({ reportDate: ymd })} />
        </Field>
        <div className="flex items-end pb-2">
          <Checkbox id="upload-abnormal" checked={details.isAbnormal} onCheckedChange={(next) => set({ isAbnormal: next === true })} label="Abnormal result" />
        </div>
      </div>
      <Field label="Notes" htmlFor="upload-notes">
        <Textarea id="upload-notes" value={details.notes} maxLength={2000} rows={2} onChange={(e) => set({ notes: e.target.value })} />
      </Field>
    </fieldset>
  );
}

function DocumentItem({ doc, canVoid, onVoid }: { doc: PatientDocumentRow; canVoid: boolean; onVoid: () => void }) {
  const timeZone = useClinicTimeZone();
  const [opening, setOpening] = useState(false);
  const [sharing, setSharing] = useState(false);

  const view = async () => {
    setOpening(true);
    try {
      const res = await getDocumentSignedUrl(doc.id);
      if (res.success && res.signedUrl) window.open(res.signedUrl, "_blank", "noopener,noreferrer");
      else notify.error(res.error || "The document could not be opened.");
    } catch (err) {
      if (noteAppError(err) !== "skew") notify.error("The document could not be opened.");
    } finally {
      setOpening(false);
    }
  };

  const share = async () => {
    setSharing(true);
    try {
      const res = await generateDocumentShareToken(doc.id);
      if (!res.success || !res.shareUrl) {
        notify.error(res.error || "The share link could not be made.");
        return;
      }
      await navigator.clipboard.writeText(`${window.location.origin}${res.shareUrl}`);
      notify.success("Share link copied. It works for 7 days.");
    } catch (err) {
      if (noteAppError(err) !== "skew") notify.error("The share link could not be copied.");
    } finally {
      setSharing(false);
    }
  };

  const voided = doc.voided;
  return (
    <li className="rounded-lg border border-border bg-surface p-3" data-document-row={doc.id} data-voided={voided ? "true" : undefined}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className={voided ? "text-body font-medium text-fg-muted line-through" : "text-body font-medium text-fg"}>{doc.title}</p>
          <p className="text-body-sm text-fg-muted">
            {[DOCUMENT_TYPE_LABEL[doc.documentType] ?? doc.documentType, doc.reportDate ? clinicDateText(`${doc.reportDate}T12:00:00Z`, timeZone) : null, sizeText(doc.sizeBytes), doc.uploadedByName]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {voided && (
            <p className="mt-1 text-body-sm text-fg" data-void-reason="">
              <Badge color="gray" size="sm">
                Voided
              </Badge>{" "}
              {clinicDateText(voided.at, timeZone)}
              {voided.byName ? ` by ${voided.byName}` : ""}: {voided.reason}
            </p>
          )}
          {!voided && doc.isAbnormal && (
            <Badge color="warning" size="sm" className="mt-1">
              Abnormal
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={view} loading={opening} startIcon={<ExternalLink aria-hidden="true" />} requiresNetwork>
            View<span className="sr-only"> {doc.title}</span>
          </Button>
          {!voided && (
            <Button variant="secondary" size="sm" onClick={share} loading={sharing} startIcon={<Link2 aria-hidden="true" />} requiresNetwork>
              Copy share link<span className="sr-only"> for {doc.title}</span>
            </Button>
          )}
          {!voided && canVoid && (
            <Button variant="danger-quiet" size="sm" onClick={onVoid}>
              Void<span className="sr-only"> {doc.title}</span>
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}

function VoidDialog({
  doc,
  onOpenChange,
  onVoided,
}: {
  doc: PatientDocumentRow | null;
  onOpenChange: (open: boolean) => void;
  onVoided: (id: string, voided: NonNullable<PatientDocumentRow["voided"]>) => void;
}) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const { profile } = useProfile();
  const voidCommand = useConfirmedCommand<{ documentId: string; reason: string }, { documentId: string; voidedAt: string; reason: string; linksRevoked: number }>({
    call: (vars, clientRequestId) => voidPatientDocumentAction(vars, clientRequestId),
    keyOf: (vars) => `${vars.documentId}:${vars.reason}`,
    onValue: (value) => {
      setError(null);
      setReason("");
      onVoided(value.documentId, { at: value.voidedAt, byName: null, reason: value.reason });
      notify.success(value.linksRevoked > 0 ? "Document voided. Its share links no longer open." : "Document voided.");
    },
    onFailure: (e) => setError(e.message),
  });
  const trimmed = reason.trim();
  const valid = trimmed.length >= VOID_REASON_MIN && trimmed.length <= VOID_REASON_MAX;

  return (
    <Dialog
      open={doc !== null}
      onOpenChange={(open) => {
        if (!open) {
          setReason("");
          setError(null);
        }
        onOpenChange(open);
      }}
    >
      <DialogContent data-void-dialog="">
        <DialogHeader>
          <DialogTitle>Void document</DialogTitle>
          <DialogDescription>
            {doc ? `"${doc.title}" stays in ${profile.patient.fullName}'s record, marked voided with your reason. Its share links stop working.` : null}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (doc && valid) void voidCommand.run({ documentId: doc.id, reason: trimmed });
          }}
        >
          <DialogBody className="flex flex-col gap-3">
            {error && (
              <Alert tone="danger" live="alert">
                {error}
              </Alert>
            )}
            <Field label="Reason" htmlFor="void-reason" required hint={`${VOID_REASON_MIN} to ${VOID_REASON_MAX} characters, e.g. "Uploaded to the wrong patient"`}>
              <Textarea id="void-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={VOID_REASON_MAX} rows={3} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" disabled={!valid} loading={voidCommand.pending}>
              Void document
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
