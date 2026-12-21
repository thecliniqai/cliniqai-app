"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { validateCouponAction } from "@/features/subscriptions/commands";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { en } from "@/messages/en";

/**
 * V2-13b 13B-06 (SUB §14.5 steps 1-2; SUB-COUPON-07): the optional offer code at "Start free trial". The server validates it (rate
 * limited, uniform refusal) and returns the description and the first debit; the client never computes a price. A UAT invite link's
 * `?code=` is read once and stripped from the address bar (`history.replaceState`): codes are bearer secrets.
 * 13B-08b (ISO-1): `onChange` reports the TYPED code (checked or not): Start sends it and the server re-validates it; Enter checks it.
 * CLQ-13: `collapsible` folds the field behind "Have an offer code?" (a disclosure button with `aria-expanded`); the field stays
 * mounted while folded (it reads and strips the link's code on mount) and the disclosure opens itself when a link carried a code.
 */
export function CodeField(props: { onChange: (code: string | null) => void; disabled?: boolean; collapsible?: boolean }) {
  const t = en.subscription.coupon;
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useRef(false);
  const [open, setOpen] = useState(!props.collapsible);
  const { onChange } = props;

  const check = async (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    setPreview(null);
    const result = await validateCouponAction({ code: trimmed });
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    setPreview(result.description);
  };

  useEffect(() => {
    // After the first paint (the server rendered an empty field): read the code once, strip it, fill it and ask the server.
    const timer = window.setTimeout(() => {
      if (read.current) return;
      read.current = true;
      const url = new URL(window.location.href);
      const fromLink = url.searchParams.get("code");
      if (!fromLink) return;
      url.searchParams.delete("code");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
      setCode(fromLink);
      setOpen(true);
      onChange(fromLink.trim() || null);
      void check(fromLink);
    }, 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const field = (
    <form
      id="coupon-region"
      hidden={!open}
      className="space-y-2"
      data-testid="coupon-field"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void check(code);
      }}
    >
      <Field label={t.field_label} htmlFor="coupon-code" help={t.field_help}>
        <div className="flex gap-2">
          <Input
            id="coupon-code"
            value={code}
            onChange={(e) => {
              const value = e.target.value.slice(0, 40);
              setCode(value);
              setPreview(null);
              setError(null);
              onChange(value.trim() || null);
            }}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            disabled={props.disabled}
            aria-describedby="coupon-result"
            aria-invalid={error ? true : undefined}
          />
          <Button type="submit" variant="secondary" className="h-11 shrink-0" loading={busy} disabled={props.disabled || !code.trim()} data-testid="coupon-check">
            {t.apply}
          </Button>
        </div>
      </Field>
      <div id="coupon-result" aria-live="polite">
        {preview ? (
          <p className="text-sm text-fg" data-testid="coupon-preview">
            <span className="font-medium">{t.applied_label}: </span>
            {preview}
          </p>
        ) : null}
        {error ? (
          <p className="text-sm text-danger-fg" data-testid="coupon-error">
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
  if (!props.collapsible) return field;
  return (
    <div className={cn("border-t border-border", open && "pb-1")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls="coupon-region"
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-control w-full items-center justify-between gap-2 rounded-sm text-body-sm font-medium text-fg-secondary hover:text-fg focus-visible:focus-ring"
        data-testid="coupon-toggle"
      >
        {en.onboarding.plan.offer_toggle}
        <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0", open && "rotate-180")} />
      </button>
      {field}
    </div>
  );
}
