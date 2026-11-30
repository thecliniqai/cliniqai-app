"use client";

import React from "react";
import {
  Activity,
  Clock,
  Users,
  CheckCircle2,
} from "lucide-react";
import { BrandMark } from "@/components/brand/brand-mark";
import { PRODUCT_NAME } from "@/lib/design/brand";

export function ClinicShowcasePanel() {
  return (
    <div className="hidden lg:flex lg:w-1/2 min-h-app bg-surface-soft/70 border-r border-border relative overflow-hidden flex-col justify-between p-10 xl:p-14 select-none">
      {/* Decorative Blueprint Background Grid Pattern */}
      <div
        className="absolute inset-0 pointer-events-none opacity-40"
        style={{
          backgroundImage: `radial-gradient(#CBD5E1 1px, transparent 1px)`,
          backgroundSize: "24px 24px",
        }}
        aria-hidden="true"
      />

      {/* Decorative subtle ambient soft glow */}
      <div
        className="absolute -top-32 -left-32 w-96 h-96 bg-accent-subtle/40 rounded-full blur-3xl pointer-events-none"
        aria-hidden="true"
      />
      <div
        className="absolute -bottom-32 -right-32 w-96 h-96 bg-accent-subtle/30 rounded-full blur-3xl pointer-events-none"
        aria-hidden="true"
      />

      {/* Top Header: Brand */}
      <div className="relative z-10 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <BrandMark size={44} decorative />
          <div>
            <span className="font-display text-title-1 text-fg block leading-tight">
              {PRODUCT_NAME}
            </span>
            <span className="text-caption font-medium text-fg-muted tracking-wide">
              Healthcare Operating System
            </span>
          </div>
        </div>
      </div>

      {/* Centerpiece: Headline + Live Clinic Simulation Card */}
      <div className="relative z-10 my-8 space-y-6 max-w-xl">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-caption font-semibold bg-accent-tint text-accent border border-accent-border mb-3">
            <span>High-Throughput Outpatient Operations</span>
          </div>
          <p className="text-2xl xl:text-3xl font-extrabold tracking-tight text-fg leading-snug">
            Streamline clinic queues, consultations, and patient records with zero operational friction.
          </p>
          <p className="text-xs xl:text-sm text-fg-secondary mt-2.5 leading-relaxed">
            Built for modern clinics and multi-doctor polyclinics. Walk-in check-in, token queues, consultations and patient records in one place.
          </p>
        </div>

        {/* Live OPD Simulation Dashboard Card */}
        <div className="bg-surface rounded-2xl border border-border/90 shadow-theme-md p-5 space-y-4">
          {/* Card Header: Doctor & Room Status */}
          <div className="flex items-center justify-between border-b border-border-subtle pb-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-full bg-accent-tint text-accent flex items-center justify-center font-bold text-xs">
                DR
              </div>
              <div>
                <p className="text-xs font-bold text-fg">
                  Dr. Ramesh Sharma
                </p>
                <p className="text-caption text-fg-muted">
                  General Medicine · Room OPD 1
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-success-bg border border-success-border/30 text-success-fg text-caption font-medium">
              <span className="w-1.5 h-1.5 rounded-full bg-success-solid animate-pulse" />
              <span>In Consultation</span>
            </div>
          </div>

          {/* Current Called Token Bar */}
          <div className="bg-accent-tint/70 border border-accent-border rounded-xl p-3 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <span className="px-2.5 py-1 bg-accent text-fg-on-accent text-xs font-bold rounded-lg shadow-2xs tabular-nums">
                Token #18
              </span>
              <div>
                <p className="text-xs font-bold text-fg">
                  Anita Sharma <span className="font-normal text-fg-muted text-caption">(42y · Female)</span>
                </p>
                <p className="text-caption text-fg-muted flex items-center gap-1.5 mt-0.5">
                  <Activity className="w-3 h-3 text-accent" />
                  <span>BP 120/80 mmHg · SpO2 99% · Pulse 72 bpm</span>
                </p>
              </div>
            </div>
            <span className="text-caption font-semibold text-accent bg-surface px-2 py-0.5 rounded-md border border-accent-border">
              Active Call
            </span>
          </div>

          {/* Quick Metrics Strip */}
          <div className="grid grid-cols-3 gap-2 text-center pt-1">
            <div className="p-2 rounded-lg bg-surface-soft border border-border-subtle">
              <div className="text-caption text-fg-muted font-medium flex items-center justify-center gap-1">
                <Users className="w-3 h-3 text-warning-fg" />
                <span>Waiting</span>
              </div>
              <div className="text-sm font-bold text-fg mt-0.5 tabular-nums">
                3 Patients
              </div>
            </div>

            <div className="p-2 rounded-lg bg-surface-soft border border-border-subtle">
              <div className="text-caption text-fg-muted font-medium flex items-center justify-center gap-1">
                <CheckCircle2 className="w-3 h-3 text-success-fg" />
                <span>Completed</span>
              </div>
              <div className="text-sm font-bold text-fg mt-0.5 tabular-nums">
                14 Today
              </div>
            </div>

            <div className="p-2 rounded-lg bg-surface-soft border border-border-subtle">
              <div className="text-caption text-fg-muted font-medium flex items-center justify-center gap-1">
                <Clock className="w-3 h-3 text-accent-fg" />
                <span>Avg Wait</span>
              </div>
              <div className="text-sm font-bold text-fg mt-0.5 tabular-nums">
                6.5 mins
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Footer */}
      <div className="relative z-10 pt-4 border-t border-border/80 text-caption text-fg-muted">
        Illustrative preview with sample data.
      </div>
    </div>
  );
}
