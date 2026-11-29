"use client";

import React, { useEffect, useId, useState } from "react";
import { MAX_MONEY_PAISE, RUPEE, formatINRPlain, parseINR } from "@/lib/money";
import { cn } from "@/lib/utils";
import { Input, type InputProps } from "./input";

/**
 * MoneyInput (DESIGN_SYSTEM §7.7; V2-10 10-01, D-1). A "₹" adornment and a right-aligned tabular value; `type="text"`,
 * `inputMode="decimal"` (the `decimal` input kind: no wheel-scroll, no `e`). While focused it shows the digits as typed
 * (grouping stripped); on blur it shows en-IN grouping (`1,25,000`, `499.50`). The value is integer **paise**:
 * `onValueChange` receives `parseINR(text)`, or null when the text is empty, not an amount with at most 2 decimals, or
 * above `maxPaise` (default the invoice cap, 10 crore rupees); its second argument says whether the field is empty (a caller that reads an empty field
 * as ₹0 checks it; an invalid amount is never ₹0). Keystrokes that cannot become an amount are ignored.
 *
 * V2-10 10-06 (item 5): an amount that is typed but not accepted (above `maxPaise`, or not an amount) stays in the field after blur, marked invalid, with
 * its reason under it (`overMaxMessage`, else "More than the allowed amount"; "Enter an amount"), so a disabled button always has a visible cause. A value
 * the caller sets afterwards replaces it.
 */
export interface MoneyInputProps
  extends Omit<InputProps, "value" | "defaultValue" | "onChange" | "kind" | "type" | "inputMode" | "startAdornment"> {
  /** Integer paise, or null for an empty field. */
  value: number | null;
  onValueChange: (paise: number | null, state: { empty: boolean }) => void;
  /** Largest accepted amount in paise (inclusive). */
  maxPaise?: number;
  /** The reason shown for an amount above `maxPaise` (e.g. "More than the balance"). */
  overMaxMessage?: string;
}

/** Text a person may be in the middle of typing: digits with optional grouping commas, one point, at most 2 decimals. */
const TYPING = /^\d[\d,]*(?:\.\d{0,2})?$|^\.\d{0,2}$|^$/;

/** The paise of `text` within `maxPaise`, or null. */
export function moneyInputValue(text: string, maxPaise: number = MAX_MONEY_PAISE): number | null {
  const paise = parseINR(text);
  return paise !== null && paise <= maxPaise ? paise : null;
}

/** Why `text` is not an accepted amount ("over" the cap, or not an "amount"), or null when it is accepted or empty. */
export function moneyInputProblem(text: string, maxPaise: number = MAX_MONEY_PAISE): "over" | "amount" | null {
  if (text.trim() === "") return null;
  const paise = parseINR(text);
  if (paise === null) return "amount";
  return paise > maxPaise ? "over" : null;
}

export const MoneyInput = React.forwardRef<HTMLInputElement, MoneyInputProps>(function MoneyInput(
  { value, onValueChange, maxPaise = MAX_MONEY_PAISE, overMaxMessage, onFocus, onBlur, className, invalid, id, ...props },
  ref,
) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState("");
  // The typed text that was not accepted, kept after blur (null: show the value).
  const [rejected, setRejected] = useState<string | null>(null);
  const messageId = `${useId()}-money`;

  // A value the caller sets (a chip, "pay the balance") replaces a rejected entry.
  useEffect(() => {
    if (value !== null) setRejected(null);
  }, [value]);

  const shown = focused ? text : rejected ?? (value === null ? "" : formatINRPlain(value));
  const problem = focused ? moneyInputProblem(text, maxPaise) : rejected !== null ? moneyInputProblem(rejected, maxPaise) : value !== null && value > maxPaise ? "over" : null;
  const message = problem === "over" ? overMaxMessage ?? "More than the allowed amount" : problem === "amount" ? "Enter an amount" : null;
  const describedBy = [props["aria-describedby"], message ? messageId : undefined].filter(Boolean).join(" ") || undefined;

  return (
    <>
      <Input
        ref={ref}
        {...props}
        id={id}
        aria-describedby={describedBy}
        kind="decimal"
        startAdornment={RUPEE}
        value={shown}
        invalid={invalid || problem !== null}
        className={cn("text-right tabular-nums", className)}
        onFocus={(event) => {
          setText(rejected ?? (value === null ? "" : formatINRPlain(value).replace(/,/g, "")));
          setFocused(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          setRejected(moneyInputProblem(text, maxPaise) === null ? null : text);
          onBlur?.(event);
        }}
        onChange={(event) => {
          const next = event.target.value.trim();
          if (!TYPING.test(next)) return;
          setText(next);
          onValueChange(moneyInputValue(next, maxPaise), { empty: next === "" });
        }}
      />
      {message && (
        <span id={messageId} role="alert" className="block text-label text-danger-fg" data-money-input-error="">
          {message}
        </span>
      )}
    </>
  );
});

MoneyInput.displayName = "MoneyInput";
