"use client";

import React from "react";
import { ToggleGroup as ToggleGroupPrimitive } from "radix-ui";
import { Check, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CHIP_DISABLED,
  CHIP_GROUP_GAP,
  CHIP_INTERACTIVE,
  CHIP_ITEM,
  FOCUS_RING,
  SUGGESTION_CHECK,
  SUGGESTION_DISABLED,
  SUGGESTION_META,
  SUGGESTION_PILL,
  SUGGESTION_PLUS,
  SUGGESTION_SELECTED,
  SUGGESTION_SELECTED_ABNORMAL,
  TILE_ABNORMAL,
  TILE_GHOST,
  TRANSITION,
  type ChipVariant,
} from "@/lib/ui/variants";

/**
 * ChipGroup (V2-06 06-02a; 06-UI-SPEC ChipGroup, CD-07; Radix ToggleGroup): the tap-first selection control.
 * - `chip`: toggle chips for filters and multi-select (pill, 32 px / 44 touch; selected = tile-selected-* + check).
 * - `tile`: quick tiles for the consult (radius-md, 32 px / 44 touch; optional trailing code or count; `ghost` for
 *   "Other…"; `abnormal` selects in the abnormal-finding colours).
 * - `option`: small option pills for duration, severity, side, dose fields (26×30 desktop, 44×44 touch; selected =
 *   Midnight fill with white text, CD-36).
 * - `suggestion`: the consult's quick picks (CLQ-27): a transparent 32 / 44 touch hit area around a 24 / 28 px tinted,
 *   dashed pill with a "+"; selected = tile-selected-* (or abnormal-finding with `abnormal`) + check. See SUGGESTION_*.
 * `type="multiple"` → buttons with `aria-pressed` in a named group; `type="single"` → `role="radiogroup"` with
 * `role="radio"` / `aria-checked` (a single choice cannot be cleared by pressing it again). Roving focus: Tab enters
 * the group once, the arrow keys move (wrapping), Space or Enter toggles; disabled items are skipped.
 */
export interface ChipItem {
  value: string;
  label: React.ReactNode;
  /** Trailing code or count (tiles: caption, tabular; chips: tabular count). */
  meta?: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
  /** Tile only (ignored by the other variants): the dashed "Other…" look. */
  ghost?: boolean;
  /** Accessible name when `label` is not text (e.g. "morning 1, afternoon 0, night 1"). */
  "aria-label"?: string;
}

interface ChipGroupBase {
  variant?: ChipVariant;
  items: readonly ChipItem[];
  /** The group's accessible name ("Complaints", "Duration"). */
  "aria-label"?: string;
  "aria-labelledby"?: string;
  /** Tile and suggestion: selected items use the abnormal-finding colours. */
  abnormal?: boolean;
  disabled?: boolean;
  className?: string;
}

export type ChipGroupProps = ChipGroupBase &
  (
    | { type: "multiple"; value: string[]; onValueChange: (value: string[]) => void }
    | { type: "single"; value: string; onValueChange: (value: string) => void }
  );

export function ChipGroup(props: ChipGroupProps) {
  const { variant = "chip", items, abnormal = false, disabled = false, className } = props;
  const groupClass = cn("flex flex-wrap items-center", CHIP_GROUP_GAP[variant], className);
  const naming = { "aria-label": props["aria-label"], "aria-labelledby": props["aria-labelledby"] };
  const suggestion = (item: ChipItem) => (
    <ToggleGroupPrimitive.Item
      key={item.value}
      value={item.value}
      disabled={item.disabled}
      aria-label={item["aria-label"]}
      className={cn(CHIP_ITEM.suggestion, item.disabled || disabled ? SUGGESTION_DISABLED : CHIP_INTERACTIVE.suggestion)}
    >
      <SuggestionPill label={item.label} meta={item.meta} icon={item.icon} abnormal={abnormal} />
    </ToggleGroupPrimitive.Item>
  );
  const children = items.map((item) => variant === "suggestion" ? suggestion(item) : (
    <ToggleGroupPrimitive.Item
      key={item.value}
      value={item.value}
      disabled={item.disabled}
      aria-label={item["aria-label"]}
      className={cn(
        CHIP_ITEM[variant],
        TRANSITION,
        FOCUS_RING,
        item.disabled || disabled ? CHIP_DISABLED : CHIP_INTERACTIVE[variant],
        variant === "tile" && item.ghost && TILE_GHOST,
        variant === "tile" && abnormal && TILE_ABNORMAL,
      )}
    >
      {variant === "chip" && (
        <Check aria-hidden="true" strokeWidth={2.25} className="hidden size-3 shrink-0 group-data-[state=on]:block" />
      )}
      {item.icon && (
        <span aria-hidden="true" className="flex text-fg-icon group-data-[state=on]:text-current [&_svg]:size-3.5">
          {item.icon}
        </span>
      )}
      <span>{item.label}</span>
      {item.meta !== undefined && (
        <small className="text-caption font-normal tabular-nums text-fg-muted group-data-[state=on]:text-current">
          {item.meta}
        </small>
      )}
    </ToggleGroupPrimitive.Item>
  ));

  if (props.type === "single") {
    return (
      <ToggleGroupPrimitive.Root
        type="single"
        loop
        value={props.value}
        // A radio choice is never cleared by pressing the selected item again.
        onValueChange={(next) => {
          if (next) props.onValueChange(next);
        }}
        disabled={disabled}
        className={groupClass}
        {...naming}
      >
        {children}
      </ToggleGroupPrimitive.Root>
    );
  }
  return (
    <ToggleGroupPrimitive.Root
      type="multiple"
      loop
      role="group"
      value={props.value}
      onValueChange={props.onValueChange}
      disabled={disabled}
      className={groupClass}
      {...naming}
    >
      {children}
    </ToggleGroupPrimitive.Root>
  );
}

/**
 * The visual pill of a suggestion (CLQ-27): "+" (a check once selected), the label, and the optional secondary text.
 * It goes inside an element carrying `SUGGESTION_HIT` (the `group/suggestion` hit area): a ChipGroup item, or a plain
 * button that adds the item and lets the pill leave the row (the prescription's favourites).
 */
export function SuggestionPill({
  label,
  meta,
  icon,
  abnormal = false,
}: {
  label: React.ReactNode;
  meta?: React.ReactNode;
  icon?: React.ReactNode;
  abnormal?: boolean;
}) {
  return (
    <span data-suggestion-pill="" className={cn(SUGGESTION_PILL, abnormal ? SUGGESTION_SELECTED_ABNORMAL : SUGGESTION_SELECTED)}>
      <Plus aria-hidden="true" strokeWidth={2.25} className={SUGGESTION_PLUS} />
      <Check aria-hidden="true" strokeWidth={2.5} className={SUGGESTION_CHECK} />
      {icon && (
        <span aria-hidden="true" className="flex [&_svg]:size-3">
          {icon}
        </span>
      )}
      <span className="min-w-0">{label}</span>
      {meta !== undefined && <small className={SUGGESTION_META}>{meta}</small>}
    </span>
  );
}
