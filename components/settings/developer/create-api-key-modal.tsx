"use client";

import React, { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { RadioGroup } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { API_SCOPES, VOICE_BOT_SCOPES, type ApiScope } from "@/lib/api/contracts/common";

/** What each scope lets a key do (D-11), as the create dialog and the key list name it. */
export const SCOPE_LABELS: Readonly<Record<ApiScope, string>> = {
  "slots:read": "Read free slots",
  "appointments:read": "Read appointments",
  "appointments:write": "Book, reschedule and cancel appointments",
  "patients:lookup": "Look up patients by mobile number",
  "webhooks:manage": "Manage webhooks",
};

type Preset = "voice_bot" | "custom";

export interface CreateApiKeyModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (name: string, scopes: ApiScope[]) => Promise<void>;
  isLoading?: boolean;
}

export function CreateApiKeyModal({ isOpen, onClose, onSubmit, isLoading = false }: CreateApiKeyModalProps) {
  const [name, setName] = useState("");
  const [preset, setPreset] = useState<Preset>("voice_bot");
  const [custom, setCustom] = useState<ApiScope[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [scopeError, setScopeError] = useState<string | null>(null);

  const scopes: ApiScope[] = preset === "voice_bot" ? [...VOICE_BOT_SCOPES] : custom;

  const reset = () => {
    setName("");
    setPreset("voice_bot");
    setCustom([]);
    setError(null);
    setScopeError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setError("Enter a name for the API key.");
      return;
    }
    if (scopes.length === 0) {
      setScopeError("Choose at least one scope.");
      return;
    }
    setError(null);
    setScopeError(null);
    try {
      await onSubmit(clean, scopes);
      reset();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Unable to create the API key. Try again.");
    }
  };

  const handleClose = () => {
    if (isLoading) return;
    reset();
    onClose();
  };

  const toggle = (scope: ApiScope, on: boolean) => {
    setScopeError(null);
    setCustom((prev) => {
      const next = new Set(prev);
      if (on) next.add(scope);
      else next.delete(scope);
      // A webhooks key holds no appointment scope and the other way round (D-11).
      if (on && scope === "webhooks:manage") return ["webhooks:manage"];
      if (on && scope !== "webhooks:manage") next.delete("webhooks:manage");
      return API_SCOPES.filter((s) => next.has(s));
    });
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open ? undefined : handleClose())}>
      <DialogContent size="md" closeLabel="Close dialog">
        <DialogHeader>
          <DialogTitle>Create API key</DialogTitle>
          <DialogDescription>Name the service that will use this key and choose what it may do. The key is shown once.</DialogDescription>
        </DialogHeader>
      <form onSubmit={handleSubmit} className="space-y-6">
        <Field label="Key name" htmlFor="api-key-name" required error={error || undefined} helpText="For example: Voice receptionist.">
          <Input
            id="api-key-name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
            placeholder="Voice receptionist"
            disabled={isLoading}
            maxLength={80}
          />
        </Field>

        <RadioGroup
          label="Access"
          orientation="vertical"
          value={preset}
          onValueChange={(v) => {
            setPreset(v as Preset);
            setScopeError(null);
          }}
          options={[
            { value: "voice_bot", label: "Voice bot (appointments)" },
            { value: "custom", label: "Custom" },
          ]}
          disabled={isLoading}
        />

        {preset === "voice_bot" ? (
          <ul className="text-sm text-fg-secondary space-y-1 pl-1" aria-label="Scopes of a voice-bot key">
            {VOICE_BOT_SCOPES.map((s) => (
              <li key={s}>
                <span className="font-mono text-xs">{s}</span>: {SCOPE_LABELS[s]}
              </li>
            ))}
          </ul>
        ) : (
          <fieldset className="space-y-1">
            <legend className="text-label font-medium text-fg-secondary mb-1">Scopes</legend>
            {API_SCOPES.map((s) => (
              <Checkbox
                key={s}
                checked={custom.includes(s)}
                onCheckedChange={(v) => toggle(s, v === true)}
                disabled={isLoading}
                label={
                  <span>
                    <span className="font-mono text-xs">{s}</span>: {SCOPE_LABELS[s]}
                  </span>
                }
              />
            ))}
            {scopeError ? (
              <p role="alert" className="text-sm text-danger-fg">
                {scopeError}
              </p>
            ) : null}
          </fieldset>
        )}

        <p className="text-sm text-fg-secondary">The key expires after 365 days, or when you remove its creator from the clinic.</p>

        <div className="flex items-center justify-end gap-3 pt-2 border-t border-border-subtle">
          <Button type="button" variant="secondary" size="md" onClick={handleClose} disabled={isLoading}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="md" loading={isLoading} disabled={isLoading}>
            Create key
          </Button>
        </div>
      </form>
      </DialogContent>
    </Dialog>
  );
}
