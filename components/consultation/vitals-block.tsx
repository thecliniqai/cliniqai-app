"use client";

import React, { useState, useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Activity, Heart, Thermometer, Wind, Weight, Ruler, Edit2, Check } from "lucide-react";
import { Vitals, vitalsSchema } from "@/features/consultation/schema";
import { clinicTimeText } from "@/lib/datetime/format";
import { useClinicTimeZone } from "@/lib/datetime/client";

/**
 * The fields `vitalsSchema` refuses, with its message (09B-06a, review A-7). The draft saver holds such vitals back (they are not sent, the other fields
 * still save), so the block marks them in place instead of the save failing.
 */
export function vitalsErrors(vitals: Vitals): Partial<Record<keyof Vitals, string>> {
  const parsed = vitalsSchema.safeParse(vitals);
  if (parsed.success) return {};
  const out: Partial<Record<keyof Vitals, string>> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path[0];
    if (typeof key === "string" && !(key in out)) out[key as keyof Vitals] = issue.message;
  }
  return out;
}

export interface VitalsBlockProps {
  vitals: Vitals;
  onChange: (updated: Vitals) => void;
  recordedBy?: string | null;
  recordedAt?: string | null;
  disabled?: boolean;
}

export function VitalsBlock({
  vitals,
  onChange,
  recordedBy,
  recordedAt,
  disabled = false,
}: VitalsBlockProps) {
  const [isEditing, setIsEditing] = useState(false);
  const timeZone = useClinicTimeZone();
  // V2-09a review B-1: a read-only record never shows the editor, even when it was open before the record was sealed (the workspace also remounts
  // this block when the record state changes, which resets the editing state).
  const editing = isEditing && !disabled;
  const invalid = useMemo(() => vitalsErrors(vitals), [vitals]);

  // Auto-calculated BMI: Weight (kg) / [Height (m)]^2
  const bmiInfo = useMemo(() => {
    if (!vitals.weight || !vitals.height || vitals.height <= 0) return null;
    const heightInMeters = vitals.height / 100;
    const bmiVal = Number((vitals.weight / (heightInMeters * heightInMeters)).toFixed(1));

    if (bmiVal < 18.5) return { val: bmiVal, label: "Underweight", color: "warning" as const };
    if (bmiVal <= 24.9) return { val: bmiVal, label: "Normal", color: "success" as const };
    if (bmiVal <= 29.9) return { val: bmiVal, label: "Overweight", color: "warning" as const };
    return { val: bmiVal, label: "Obese", color: "error" as const };
  }, [vitals.weight, vitals.height]);

  // Clinical Abnormal Badges
  const bpBadge = useMemo(() => {
    if (!vitals.systolic && !vitals.diastolic) return null;
    if ((vitals.systolic && vitals.systolic >= 140) || (vitals.diastolic && vitals.diastolic >= 90)) {
      return { label: "High BP", color: "error" as const };
    }
    if ((vitals.systolic && vitals.systolic < 90) || (vitals.diastolic && vitals.diastolic < 60)) {
      return { label: "Low BP", color: "warning" as const };
    }
    return { label: "Normal", color: "success" as const };
  }, [vitals.systolic, vitals.diastolic]);

  const pulseBadge = useMemo(() => {
    if (!vitals.pulse) return null;
    if (vitals.pulse > 100) return { label: "Tachycardia", color: "warning" as const };
    if (vitals.pulse < 60) return { label: "Bradycardia", color: "warning" as const };
    return { label: "Normal", color: "success" as const };
  }, [vitals.pulse]);

  const spo2Badge = useMemo(() => {
    if (!vitals.spo2) return null;
    if (vitals.spo2 < 95) return { label: "Low Oxygen", color: "error" as const };
    return { label: "Normal", color: "success" as const };
  }, [vitals.spo2]);

  const tempBadge = useMemo(() => {
    if (!vitals.temperature) return null;
    if (vitals.temperature > 102.0) return { label: "High Fever", color: "error" as const };
    if (vitals.temperature > 99.5) return { label: "Fever", color: "warning" as const };
    return { label: "Normal", color: "success" as const };
  }, [vitals.temperature]);

  const handleFieldChange = (field: keyof Vitals, val: string) => {
    const num = val === "" ? null : Number(val);
    const updated = { ...vitals, [field]: num };

    // Update calculated BMI
    if (field === "weight" || field === "height") {
      const w = field === "weight" ? num : vitals.weight;
      const h = field === "height" ? num : vitals.height;
      if (w && h && h > 0) {
        const hm = h / 100;
        updated.bmi = Number((w / (hm * hm)).toFixed(1));
      } else {
        updated.bmi = null;
      }
    }

    onChange(updated);
  };

  const hasAnyVitals =
    vitals.systolic ||
    vitals.diastolic ||
    vitals.pulse ||
    vitals.temperature ||
    vitals.spo2 ||
    vitals.weight ||
    vitals.height;

  return (
    <div className="rounded-xl border border-border bg-surface p-5 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle pb-4 mb-4">
        <div>
          <h3 className="text-base font-semibold text-fg flex items-center gap-2">
            <Activity className="w-5 h-5 text-accent" />
            Vital Signs
          </h3>
          {(recordedBy || recordedAt) && (
            <p className="text-xs text-fg-muted mt-0.5">
              Recorded by {recordedBy || "Staff"}{" "}
              {recordedAt ? `at ${clinicTimeText(recordedAt, timeZone)}` : ""}
            </p>
          )}
        </div>

        {!disabled && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setIsEditing(!editing)}
            aria-label="Edit vitals"
            className="text-xs text-accent hover:text-accent-hover gap-1.5"
          >
            {editing ? (
              <>
                <Check className="w-4 h-4" /> Done
              </>
            ) : (
              <>
                <Edit2 className="w-4 h-4" /> {hasAnyVitals ? "Edit Vitals" : "Record Vitals"}
              </>
            )}
          </Button>
        )}
      </div>

      {editing ? (
        /* Edit Mode: Clean Form Inputs */
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-4">
          {/* BP */}
          <div className="space-y-1 col-span-2 sm:col-span-2">
            <p className="text-xs font-medium text-fg-secondary">Blood Pressure (mmHg)</p>
            <div className="flex items-center gap-2">
              <Input
                type="number"
                placeholder="Sys"
                aria-label="Systolic blood pressure (mmHg)"
                value={vitals.systolic ?? ""}
                onChange={(e) => handleFieldChange("systolic", e.target.value)}
                aria-invalid={invalid.systolic ? true : undefined}
                className="h-10 text-sm"
                min={50}
                max={250}
              />
              <span className="text-fg-subtle font-medium">/</span>
              <Input
                type="number"
                placeholder="Dia"
                aria-label="Diastolic blood pressure (mmHg)"
                value={vitals.diastolic ?? ""}
                onChange={(e) => handleFieldChange("diastolic", e.target.value)}
                aria-invalid={invalid.diastolic ? true : undefined}
                className="h-10 text-sm"
                min={30}
                max={150}
              />
            </div>
            {vitals.systolic && vitals.diastolic && vitals.systolic <= vitals.diastolic && (
              <p className="text-caption text-danger-fg font-medium">Sys must be &gt; Dia</p>
            )}
          </div>

          {/* Pulse */}
          <div className="space-y-1">
            <label htmlFor="vitals-pulse" className="text-xs font-medium text-fg-secondary">Pulse (bpm)</label>
            <Input id="vitals-pulse"
              type="number"
              placeholder="72"
              value={vitals.pulse ?? ""}
              onChange={(e) => handleFieldChange("pulse", e.target.value)}
                aria-invalid={invalid.pulse ? true : undefined}
              className="h-10 text-sm"
              min={30}
              max={220}
            />
          </div>

          {/* SpO2 */}
          <div className="space-y-1">
            <label htmlFor="vitals-spo2" className="text-xs font-medium text-fg-secondary">SpO2 (%)</label>
            <Input id="vitals-spo2"
              type="number"
              placeholder="98"
              value={vitals.spo2 ?? ""}
              onChange={(e) => handleFieldChange("spo2", e.target.value)}
                aria-invalid={invalid.spo2 ? true : undefined}
              className="h-10 text-sm"
              min={50}
              max={100}
            />
          </div>

          {/* Temperature */}
          <div className="space-y-1">
            <label htmlFor="vitals-temp" className="text-xs font-medium text-fg-secondary">Temp (°F)</label>
            <Input id="vitals-temp"
              type="number"
              step="0.1"
              placeholder="98.6"
              value={vitals.temperature ?? ""}
              onChange={(e) => handleFieldChange("temperature", e.target.value)}
                aria-invalid={invalid.temperature ? true : undefined}
              className="h-10 text-sm"
              min={90}
              max={110}
            />
          </div>

          {/* Weight */}
          <div className="space-y-1">
            <label htmlFor="vitals-weight" className="text-xs font-medium text-fg-secondary">Weight (kg)</label>
            <Input id="vitals-weight"
              type="number"
              step="0.1"
              placeholder="70"
              value={vitals.weight ?? ""}
              onChange={(e) => handleFieldChange("weight", e.target.value)}
                aria-invalid={invalid.weight ? true : undefined}
              className="h-10 text-sm"
              min={0.5}
              max={300}
            />
          </div>

          {/* Height */}
          <div className="space-y-1">
            <label htmlFor="vitals-height" className="text-xs font-medium text-fg-secondary">Height (cm)</label>
            <Input id="vitals-height"
              type="number"
              placeholder="170"
              value={vitals.height ?? ""}
              onChange={(e) => handleFieldChange("height", e.target.value)}
                aria-invalid={invalid.height ? true : undefined}
              className="h-10 text-sm"
              min={20}
              max={250}
            />
          </div>
        </div>
      ) : (
        /* Read / Dashboard Summary Cards */
        /* CLQ-5: columns follow the space the block actually gets (the consult workspace is a narrow column on desktop), and
           each tile lets its badge wrap under the label instead of overflowing; clinical text is never truncated. The 8rem minimum
           keeps two tiles per row on a 360 px phone. */
        <div data-vitals-grid="" className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-3">
          {/* BP */}
          <div data-vitals-tile="" className="min-w-0 rounded-lg border border-border-subtle bg-canvas/50 p-3 flex flex-col justify-between">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-fg-muted mb-1">
              <span className="flex min-w-0 items-center gap-1 font-medium">
                <Heart className="w-3.5 h-3.5 text-danger-fg" /> BP
              </span>
              {bpBadge && <Badge data-vitals-badge="" color={bpBadge.color} size="sm">{bpBadge.label}</Badge>}
            </div>
            <div className="text-base font-semibold text-fg">
              {vitals.systolic && vitals.diastolic ? (
                <span>
                  {vitals.systolic}/{vitals.diastolic} <span className="text-xs text-fg-muted font-normal">mmHg</span>
                </span>
              ) : (
                <span className="text-fg-subtle font-normal text-sm">--</span>
              )}
            </div>
          </div>

          {/* Pulse */}
          <div data-vitals-tile="" className="min-w-0 rounded-lg border border-border-subtle bg-canvas/50 p-3 flex flex-col justify-between">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-fg-muted mb-1">
              <span className="flex min-w-0 items-center gap-1 font-medium">
                <Activity className="w-3.5 h-3.5 text-accent" /> Pulse
              </span>
              {pulseBadge && <Badge data-vitals-badge="" color={pulseBadge.color} size="sm">{pulseBadge.label}</Badge>}
            </div>
            <div className="text-base font-semibold text-fg">
              {vitals.pulse ? (
                <span>
                  {vitals.pulse} <span className="text-xs text-fg-muted font-normal">bpm</span>
                </span>
              ) : (
                <span className="text-fg-subtle font-normal text-sm">--</span>
              )}
            </div>
          </div>

          {/* SpO2 */}
          <div data-vitals-tile="" className="min-w-0 rounded-lg border border-border-subtle bg-canvas/50 p-3 flex flex-col justify-between">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-fg-muted mb-1">
              <span className="flex min-w-0 items-center gap-1 font-medium">
                <Wind className="w-3.5 h-3.5 text-info-fg" /> SpO2
              </span>
              {spo2Badge && <Badge data-vitals-badge="" color={spo2Badge.color} size="sm">{spo2Badge.label}</Badge>}
            </div>
            <div className="text-base font-semibold text-fg">
              {vitals.spo2 ? (
                <span>
                  {vitals.spo2} <span className="text-xs text-fg-muted font-normal">%</span>
                </span>
              ) : (
                <span className="text-fg-subtle font-normal text-sm">--</span>
              )}
            </div>
          </div>

          {/* Temp */}
          <div data-vitals-tile="" className="min-w-0 rounded-lg border border-border-subtle bg-canvas/50 p-3 flex flex-col justify-between">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-fg-muted mb-1">
              <span className="flex min-w-0 items-center gap-1 font-medium">
                <Thermometer className="w-3.5 h-3.5 text-warning-fg" /> Temp
              </span>
              {tempBadge && <Badge data-vitals-badge="" color={tempBadge.color} size="sm">{tempBadge.label}</Badge>}
            </div>
            <div className="text-base font-semibold text-fg">
              {vitals.temperature ? (
                <span>
                  {vitals.temperature} <span className="text-xs text-fg-muted font-normal">°F</span>
                </span>
              ) : (
                <span className="text-fg-subtle font-normal text-sm">--</span>
              )}
            </div>
          </div>

          {/* Weight & Height */}
          <div data-vitals-tile="" className="min-w-0 rounded-lg border border-border-subtle bg-canvas/50 p-3 flex flex-col justify-between">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-fg-muted mb-1">
              <span className="flex min-w-0 items-center gap-1 font-medium">
                <Weight className="w-3.5 h-3.5 text-fg-secondary" /> Wt / Ht
              </span>
            </div>
            <div className="text-sm font-semibold text-fg">
              {vitals.weight || vitals.height ? (
                <span>
                  {vitals.weight ? `${vitals.weight}kg` : "--"}{" "}
                  <span className="text-fg-subtle font-normal">/</span>{" "}
                  {vitals.height ? `${vitals.height}cm` : "--"}
                </span>
              ) : (
                <span className="text-fg-subtle font-normal text-sm">--</span>
              )}
            </div>
          </div>

          {/* BMI */}
          <div data-vitals-tile="" className="min-w-0 rounded-lg border border-border-subtle bg-canvas/50 p-3 flex flex-col justify-between">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-fg-muted mb-1">
              <span className="flex min-w-0 items-center gap-1 font-medium">
                <Ruler className="w-3.5 h-3.5 text-accent-fg" /> BMI
              </span>
              {bmiInfo && <Badge data-vitals-badge="" color={bmiInfo.color} size="sm">{bmiInfo.label}</Badge>}
            </div>
            <div className="text-base font-semibold text-fg">
              {bmiInfo ? (
                <span>
                  {bmiInfo.val} <span className="text-xs text-fg-muted font-normal">kg/m²</span>
                </span>
              ) : (
                <span className="text-fg-subtle font-normal text-sm">--</span>
              )}
            </div>
          </div>
        </div>
      )}
      {!disabled && Object.keys(invalid).length > 0 && (
        <p data-vitals-invalid="" className="mt-3 text-body-sm font-medium text-danger-fg">
          Not saved until corrected: {Object.values(invalid).join("; ")}.
        </p>
      )}
    </div>
  );
}
