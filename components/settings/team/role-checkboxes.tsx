"use client";

import React, { useId } from "react";
import { CircleAlert } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import type { UserRole } from "@/lib/db/types";
import { sortRoles } from "@/lib/permissions";
import { ROLE_LABELS } from "@/features/staff/formatters";
import { ROLE_HINT } from "@/components/staff/roles";

/**
 * CLQ-19: the role checkbox group of the invite form and the role editor. A `fieldset` named by its legend; each role is a checkbox whose hint is
 * its description. At least one role is required: the caller passes `error` when none is chosen, shown under the group as an alert and tied to it.
 * `options` is what this viewer may offer (never owner, PO D3). The value is kept in the fixed display order (D10).
 */
export function RoleCheckboxes({
  legend = "Roles",
  options,
  value,
  onChange,
  error,
  hint,
  firstRef,
  disabled,
  idPrefix,
}: {
  legend?: string;
  options: readonly UserRole[];
  value: readonly UserRole[];
  onChange: (roles: UserRole[]) => void;
  error?: string | null;
  hint?: React.ReactNode;
  /** The first checkbox, for moving focus to the group when the form is refused. */
  firstRef?: React.Ref<HTMLButtonElement>;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const generated = useId();
  const base = idPrefix ?? generated;
  const hintId = hint ? `${base}-hint` : undefined;
  const errorId = error ? `${base}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  const ordered = sortRoles(options);
  return (
    <fieldset className="flex flex-col gap-1.5" aria-describedby={describedBy} data-role-checkboxes="">
      <legend className="mb-1.5 text-label font-medium text-fg">
        {legend}
        <span aria-hidden="true" className="ml-0.5 text-danger-fg">
          *
        </span>
        <span className="sr-only"> (choose at least one)</span>
      </legend>
      <div className="flex flex-col gap-1">
        {ordered.map((r, i) => {
          const boxId = `${base}-${r}`;
          return (
            <div key={r} className="flex flex-col" data-role-option={r}>
              <Checkbox
                id={boxId}
                ref={i === 0 ? firstRef : undefined}
                label={ROLE_LABELS[r]}
                checked={value.includes(r)}
                disabled={disabled}
                aria-describedby={`${boxId}-hint`}
                onCheckedChange={(checked) => onChange(sortRoles(checked === true ? [...value, r] : value.filter((v) => v !== r)))}
              />
              <p id={`${boxId}-hint`} className="pl-6 text-label text-fg-muted">
                {ROLE_HINT[r]}
              </p>
            </div>
          );
        })}
      </div>
      {hint && (
        <p id={hintId} className="text-label text-fg-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} role="alert" className="flex items-start gap-1 text-label text-danger-fg">
          <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{error}</span>
        </p>
      )}
    </fieldset>
  );
}
