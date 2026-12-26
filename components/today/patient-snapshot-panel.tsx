"use client";

import { Suspense, use } from "react";
import { PatientSnapshotView } from "@/components/clinical/patient-snapshot";
import type { PatientSnapshot } from "@/features/consultation/snapshot";

/**
 * The snapshot of the Next patient, beside the Next card in Today's doctor mode (V2-09b 09B-04a, R-13, AI-10; the V2-08 hand-off). 768 px and up; below it
 * the consult's own patient context has the same lines. Deterministic (`public.patient_snapshot`), gated by `assist.snapshot`: not entitled, the panel is not
 * drawn at all.
 */
export interface SnapshotPanelData {
  snapshot: PatientSnapshot;
  /** `assist.vitals`: range flags on the latest vitals. */
  flags: boolean;
}

/** The patient the server saw as Next, and their snapshot as a separate read the page did not wait for (null: none, or it could not be read). */
export interface SnapshotPanelSource {
  patientId: string;
  data: Promise<SnapshotPanelData | null>;
}

const PANEL = "hidden rounded-lg border border-border bg-surface px-4 py-3.5 md:block";

/** Holds its place beside the Next card while the snapshot is read; with none it is not drawn, and the card takes the row. */
export function PatientSnapshotPanel({ name, source }: { name: string; source: Promise<SnapshotPanelData | null> }) {
  return (
    <Suspense fallback={<aside aria-label="Patient snapshot" aria-busy="true" className={PANEL} />}>
      <LoadedSnapshot name={name} source={source} />
    </Suspense>
  );
}

function LoadedSnapshot({ name, source }: { name: string; source: Promise<SnapshotPanelData | null> }) {
  const data = use(source);
  if (!data) return null;
  return (
    <aside aria-label="Patient snapshot" data-snapshot-panel="" className={PANEL}>
      <p className="mb-2 text-caption font-semibold tracking-caps text-fg-muted uppercase">Snapshot · {name}</p>
      <PatientSnapshotView snapshot={data.snapshot} flags={data.flags} />
    </aside>
  );
}
