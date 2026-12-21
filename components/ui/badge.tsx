import React from "react";
import { cn } from "@/lib/utils";

export type BadgeVariant = "light" | "solid";
export type BadgeColor = "primary" | "success" | "warning" | "error" | "info" | "gray";
export type BadgeSize = "sm" | "md";

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant;
  color?: BadgeColor;
  size?: BadgeSize;
  startIcon?: React.ReactNode;
  endIcon?: React.ReactNode;
}

export function Badge({
  variant = "light",
  color = "primary",
  size = "md",
  startIcon,
  endIcon,
  className,
  children,
  ...props
}: BadgeProps) {
  const baseStyles =
    "inline-flex items-center justify-center font-medium rounded-full select-none gap-1 shrink-0";

  const sizeStyles = {
    sm: "px-2 py-0.5 text-caption leading-tight",
    md: "px-2.5 py-0.5 text-xs leading-normal",
  }[size];

  const colorStyles = {
    light: {
      primary: "bg-accent-subtle text-accent border border-accent/20",
      success: "bg-success-bg text-success-fg border border-success-border/30",
      warning: "bg-warning-bg text-warning-fg border border-warning-border/30",
      error: "bg-danger-bg text-danger-fg border border-danger-border/30",
      info: "bg-info-bg text-info-fg border border-info-border/30",
      gray: "bg-surface-muted text-fg-secondary border border-border",
    },
    solid: {
      primary: "bg-accent text-fg-on-accent",
      success: "bg-success-solid text-fg-on-accent",
      warning: "bg-warning-solid text-fg-on-accent",
      error: "bg-danger-solid text-fg-on-accent",
      info: "bg-info-solid text-fg-on-accent",
      gray: "bg-fg-secondary text-fg-on-accent",
    },
  }[variant][color];

  return (
    <span
      className={cn(baseStyles, sizeStyles, colorStyles, className)}
      {...props}
    >
      {startIcon && <span className="shrink-0 flex items-center">{startIcon}</span>}
      <span>{children}</span>
      {endIcon && <span className="shrink-0 flex items-center">{endIcon}</span>}
    </span>
  );
}

// Preset helpers for clinical states
export function StatusBadge({ status }: { status: string }) {
  switch (status.toLowerCase()) {
    case "waiting":
      return <Badge color="warning" size="sm">Waiting</Badge>;
    case "in_consultation":
    case "in-consultation":
    case "with_doctor":
      // 06-09e (design review L7): With doctor is Care Teal everywhere, never the info/primary blue (06-UI-SPEC status
      // table, `lib/visit-status.ts`); the v1 label stays until V2-08/V2-11 move these screens onto StatusChip.
      return (
        <Badge color="gray" size="sm" className="bg-status-with-doctor-bg text-status-with-doctor-fg border border-status-with-doctor-border">
          In Consultation
        </Badge>
      );
    case "completed":
      return <Badge color="success" size="sm">Completed</Badge>;
    case "cancelled":
    case "canceled":
      return <Badge color="error" size="sm">Cancelled</Badge>;
    case "no_show":
    case "no-show":
      return <Badge color="gray" size="sm">No Show</Badge>;
    default:
      return <Badge color="gray" size="sm" className="capitalize">{status.replace(/_/g, " ")}</Badge>;
  }
}
