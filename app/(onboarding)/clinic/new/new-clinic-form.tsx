"use client";

import { focusOnMount } from "@/lib/ui/focus-on-mount";
import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { createClinic } from "@/features/clinics/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { Building2, ArrowRight } from "lucide-react";

export function NewClinicForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    const formData = new FormData();
    formData.append("name", name);

    const res = await createClinic(formData);

    if (!res.success) {
      setError(res.error);
      setLoading(false);
      return;
    }

    // V2-13b 13B-02: a new clinic starts incomplete; billing setup is the next step.
    router.push("/onboarding/billing");
  };

  return (
    <main className="min-h-app bg-surface-soft/70 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-surface p-8 sm:p-10 rounded-2xl border border-border shadow-theme-sm">
        <div className="mb-8 text-center flex flex-col items-center">
          <div className="w-12 h-12 rounded-2xl bg-accent text-fg-on-accent flex items-center justify-center mb-4 shadow-theme-xs">
            <Building2 className="w-6 h-6" />
          </div>
          <div className="inline-flex items-center px-2.5 py-0.5 rounded-full text-caption font-semibold bg-accent-subtle text-accent-fg border border-accent-border mb-2">
            Step 1 of 2
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-fg">
            Setup your clinic
          </h1>
          <p className="text-sm text-fg-muted mt-1.5 max-w-xs">
            Name your clinic workspace to initialize your patient roster
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5">
          <Field
            label="Clinic Name"
            htmlFor="clinic-name"
            error={error || undefined}
            help="e.g. Apollo Family Health Clinic"
            required
          >
            <Input
              id="clinic-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Enter clinic name"
              required
              ref={focusOnMount}
            />
          </Field>

          <Button
            type="submit"
            variant="primary"
            loading={loading}
            className="w-full h-11 text-sm font-semibold gap-2 shadow-theme-xs"
          >
            <span>Create Clinic</span>
            <ArrowRight className="w-4 h-4" />
          </Button>
        </form>

        <div className="mt-8 pt-6 border-t border-border-subtle text-center">
          <p className="text-xs text-fg-subtle">
            You will be assigned as the founding Clinic Owner
          </p>
        </div>
      </div>
    </main>
  );
}

