"use client";

import React, { useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { BrandMark } from "@/components/brand/brand-mark";
import { PRODUCT_NAME } from "@/lib/design/brand";

/**
 * Mobile-only brand header shown above the auth forms (the showcase panel covers desktop). V2-06 06-04b: the CliniQ
 * AI mark (decorative beside the name) and the product name from `PRODUCT_NAME` in the display face.
 */
export function AuthMobileBrand() {
  return (
    <div className="lg:hidden flex items-center gap-2.5 pb-2 border-b border-border">
      <BrandMark size={36} decorative />
      <span className="font-display text-title-2 text-fg">{PRODUCT_NAME}</span>
    </div>
  );
}

/**
 * Live region for form errors and notices. It is always rendered so screen readers announce changes to it.
 */
export function FormMessage({
  id,
  tone,
  message,
}: {
  id: string;
  tone: "error" | "info";
  message: string | null;
}) {
  return (
    <div id={id} aria-live={tone === "error" ? "assertive" : "polite"} aria-atomic="true">
      {message && (
        <p
          className={cn(
            "p-3.5 text-sm rounded-xl border leading-relaxed",
            tone === "error"
              ? "bg-danger-bg border-danger-border/30 text-danger-fg"
              : "bg-accent-tint border-accent-border text-fg-secondary",
          )}
        >
          {message}
        </p>
      )}
    </div>
  );
}

export interface PasswordInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "autoComplete"> {
  id: string;
  autoComplete: "current-password" | "new-password";
  invalid?: boolean;
}

/** Password field with a show/hide toggle (AUTH_REDESIGN §5: paste, managers and a show-password toggle). */
export const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ id, invalid = false, className, ...props }, ref) => {
    const [visible, setVisible] = useState(false);
    return (
      <div className="relative w-full">
        <input
          ref={ref}
          id={id}
          type={visible ? "text" : "password"}
          aria-invalid={invalid || undefined}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={cn(
            "w-full min-h-[44px] ps-3.5 pe-12 py-2.5 text-sm rounded-lg border bg-surface text-fg placeholder:text-fg-placeholder transition-colors shadow-theme-xs",
            "focus:outline-none focus:ring-3 focus:ring-offset-0",
            invalid
              ? "border-danger-solid focus:border-danger-solid focus:ring-danger-solid/15"
              : "border-border-strong focus:border-accent focus:ring-ring/15",
            "disabled:opacity-50 disabled:bg-surface-soft disabled:cursor-not-allowed",
            className,
          )}
          {...props}
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? "Hide password" : "Show password"}
          aria-pressed={visible}
          aria-controls={id}
          className="absolute inset-y-0 end-0 flex items-center justify-center w-11 text-fg-muted hover:text-fg rounded-e-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {visible ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
        </button>
      </div>
    );
  },
);

PasswordInput.displayName = "PasswordInput";
