"use client";

import React from "react";
import { Plus, Trash2 } from "lucide-react";
import { INVOICE_ITEM_LIMITS, invoiceItemFieldErrors } from "@/features/billing/schema";
import { formatINR, fromPaise } from "@/lib/money";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/ui/money-input";
import { NativeSelect } from "@/components/ui/native-select";

/** The kinds of bill item the doctor adds at sign-off (CLQ-28); the consultation fee is its own line. */
export type SignBillItemType = "procedure" | "medicine" | "other";

/** One bill item as the doctor types it: money in integer paise (D-1), the quantity as typed. */
export interface SignBillItemDraft {
  key: string;
  item_type: SignBillItemType;
  description: string;
  unitPaise: number | null;
  quantity: string;
}

/** The bill keeps at most 50 lines (the database's 1 to 50), one of them the consultation fee. */
const INVOICE_ITEM_LIMITS_ITEMS_MAX = 49;

const ITEM_TYPE_LABELS: Record<SignBillItemType, string> = { procedure: "Procedure", medicine: "Medicine", other: "Other" };

export function newSignBillItem(): SignBillItemDraft {
  return { key: crypto.randomUUID(), item_type: "procedure", description: "", unitPaise: null, quantity: "1" };
}

/** The field errors of one item, with the same bounds the database enforces (`invoiceItemFieldErrors`, as the checkout drawer's charge row). */
export function signBillItemErrors(item: SignBillItemDraft): { description?: string; unit_price?: string; quantity?: string } {
  return invoiceItemFieldErrors({
    description: item.description,
    unit_price: item.unitPaise === null ? "" : fromPaise(item.unitPaise),
    quantity: item.quantity.trim() === "" ? Number.NaN : Number(item.quantity),
  });
}

/** The line total of an item in paise (0 while the price or quantity is not a valid amount). */
export function signBillItemTotalPaise(item: SignBillItemDraft): number {
  const qty = Number(item.quantity);
  if (item.unitPaise === null || !Number.isInteger(qty) || qty < 1) return 0;
  return item.unitPaise * qty;
}

interface SignAndBillItemsProps {
  items: SignBillItemDraft[];
  onChange: (items: SignBillItemDraft[]) => void;
  /** Show every field error (after a submit attempt); before it only what the doctor has typed is checked. */
  showErrors: boolean;
  disabled?: boolean;
}

/**
 * CLQ-28: the bill items the doctor adds on Sign & Bill (procedure, medicine, other: description, unit price, quantity). The same controls and checks as
 * the checkout drawer's charge row (Input, MoneyInput, `invoiceItemFieldErrors`), plus the type and quantity the doctor sets here. Shown only when the
 * clinic allows it (`sign_and_bill_context.bill_items`); the server refuses the items otherwise.
 */
export function SignAndBillItems({ items, onChange, showErrors, disabled }: SignAndBillItemsProps) {
  const update = (key: string, patch: Partial<SignBillItemDraft>) => onChange(items.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  // Focus (keyboard and screen-reader users): a new row's description; after a removal, "Add item" (the removed button is gone).
  const focusNext = React.useRef<string | null>(null);
  const addRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    if (target === "add") addRef.current?.focus();
    else document.getElementById(target)?.focus();
  }, [items]);
  const remove = (key: string) => {
    onChange(items.filter((it) => it.key !== key));
    focusNext.current = "add";
  };
  const add = () => {
    onChange([...items, newSignBillItem()]);
    focusNext.current = `bill_item_${items.length}_description`;
  };
  const atLimit = items.length >= INVOICE_ITEM_LIMITS_ITEMS_MAX;

  return (
    <div className="space-y-3" data-sign-bill-items="">
      {items.map((item, index) => {
        const all = signBillItemErrors(item);
        const errors = {
          description: showErrors || item.description !== "" ? all.description : undefined,
          unit_price: showErrors || item.unitPaise !== null ? all.unit_price : undefined,
          quantity: all.quantity,
        };
        const base = `bill_item_${index}`;
        return (
          <fieldset key={item.key} data-sign-bill-item={index} className="p-3 rounded-xl border border-border bg-surface space-y-3">
            <legend className="sr-only">Bill item {index + 1}</legend>
            <div className="grid grid-cols-6 sm:grid-cols-12 gap-3">
              <Field label="Description" htmlFor={`${base}_description`} required error={errors.description} className="col-span-6 sm:col-span-12">
                <Input
                  id={`${base}_description`}
                  value={item.description}
                  disabled={disabled}
                  maxLength={INVOICE_ITEM_LIMITS.descriptionMax + 20}
                  placeholder="e.g. Dressing, Injection"
                  onChange={(e) => update(item.key, { description: e.target.value })}
                />
              </Field>
              <Field label="Type" htmlFor={`${base}_type`} className="col-span-6 sm:col-span-4">
                <NativeSelect
                  id={`${base}_type`}
                  value={item.item_type}
                  disabled={disabled}
                  onChange={(e) => update(item.key, { item_type: e.target.value as SignBillItemType })}
                >
                  {(Object.keys(ITEM_TYPE_LABELS) as SignBillItemType[]).map((t) => (
                    <option key={t} value={t}>
                      {ITEM_TYPE_LABELS[t]}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              <Field label="Unit price" htmlFor={`${base}_price`} required error={errors.unit_price} className="col-span-3 sm:col-span-4">
                <MoneyInput
                  id={`${base}_price`}
                  value={item.unitPaise}
                  disabled={disabled}
                  maxPaise={INVOICE_ITEM_LIMITS.priceMax * 100}
                  onValueChange={(paise) => update(item.key, { unitPaise: paise })}
                />
              </Field>
              <Field label="Qty" htmlFor={`${base}_qty`} required error={errors.quantity} className="col-span-3 sm:col-span-4">
                <Input
                  id={`${base}_qty`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={INVOICE_ITEM_LIMITS.quantityMax}
                  step={1}
                  value={item.quantity}
                  disabled={disabled}
                  onChange={(e) => update(item.key, { quantity: e.target.value })}
                />
              </Field>
              <div className="col-span-6 sm:col-span-12 flex items-center justify-between gap-2">
                <span className="text-xs text-fg-secondary">
                  Line total <span className="font-semibold text-fg" data-sign-bill-item-total="">{formatINR(signBillItemTotalPaise(item))}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={disabled}
                  onClick={() => remove(item.key)}
                  aria-label={`Remove bill item ${index + 1}`}
                  startIcon={<Trash2 />}
                >
                  Remove
                </Button>
              </div>
            </div>
          </fieldset>
        );
      })}

      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled || atLimit}
        ref={addRef}
        onClick={add}
        startIcon={<Plus />}
        data-sign-bill-add-item=""
      >
        Add item
      </Button>
    </div>
  );
}
