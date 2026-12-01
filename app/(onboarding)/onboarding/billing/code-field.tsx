"use client";

import { useEffect, useRef, useState } from "react";
import { validateCouponAction } from "@/features/subscriptions/commands";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { en } from "@/messages/en";

/**
 * V2-13b 13B-06 (SUB §14.5 steps 1-2; SUB-COUPON-07): the optional offer code at "Start free trial". The server validates it (rate
 * limited, uniform refusal) and returns the description and the first debit; the client never computes a price. A UAT invite link's
 * `?code=` is read once and stripped from the address bar (`history.replaceState`): codes are bearer secrets.
 */
export function CodeField(props: { onChange: (code: string | null) => void; disabled?: boolean }) {
  const t = en.subscription.coupon;
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useRef(false);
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
      onChange(null);
      return;
    }
    setPreview(result.description);
    onChange(trimmed);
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
      void check(fromLink);
    }, 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-2" data-testid="coupon-field">
      <Field label={t.field_label} htmlFor="coupon-code" help={t.field_help}>
        <div className="flex gap-2">
          <Input
            id="coupon-code"
            value={code}
            onChange={(e) => {
              setCode(e.target.value.slice(0, 40));
              if (preview || error) {
                setPreview(null);
                setError(null);
                onChange(null);
              }
            }}
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            disabled={props.disabled}
            aria-describedby="coupon-result"
          />
          <Button variant="secondary" className="h-11 shrink-0" loading={busy} disabled={props.disabled || !code.trim()} onClick={() => check(code)} data-testid="coupon-check">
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
          <p className="text-sm text-danger-fg" role="alert" data-testid="coupon-error">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
