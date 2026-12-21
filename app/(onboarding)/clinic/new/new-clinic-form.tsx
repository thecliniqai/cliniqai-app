"use client";

import { focusOnMount } from "@/lib/ui/focus-on-mount";
import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight } from "lucide-react";
import { createClinic } from "@/features/clinics/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { OnboardingShell, VerifiedChip } from "@/components/onboarding/onboarding-shell";
import { fill } from "@/components/onboarding/steps";
import { en } from "@/messages/en";

/**
 * Step 1 of 4 (CLQ-13; PO D8: the clinic name only, the one thing `create_clinic_with_owner` takes). Same `createClinic` call and
 * the same `router.push("/onboarding/billing")`, which the proxy turns into a full document load (the billing page is its own
 * document so the Razorpay policy applies; `BillingDocumentGuard`). The server's fixed error text shows under the field, which
 * takes focus again.
 */
export function NewClinicForm({ fullName, email }: { fullName: string | null; email: string | null }) {
  const t = en.onboarding.clinic;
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
      document.getElementById("clinic-name")?.focus();
      return;
    }

    // V2-13b 13B-02: a new clinic starts incomplete; billing setup is the next step.
    router.push("/onboarding/billing");
  };

  return (
    <OnboardingShell
      step={1}
      testId="clinic-new"
      title={t.title}
      eyebrow={<VerifiedChip>{t.eyebrow}</VerifiedChip>}
      lead={fullName ? `${fill(t.greeting, { name: fullName })} ${t.lead}` : t.lead}
      aside={{ title: t.aside_title, items: t.aside }}
      signedInAs={email}
    >
      <form onSubmit={handleSubmit} className="mt-6 grid gap-4 min-[45rem]:mt-8" noValidate>
        <Field label={t.label} htmlFor="clinic-name" error={error || undefined} hint={t.hint}>
          <Input
            id="clinic-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="organization"
            enterKeyHint="go"
            ref={focusOnMount}
          />
        </Field>
        <Button type="submit" variant="primary" loading={loading} className="w-full min-h-control">
          {loading ? t.busy : t.submit}
          {loading ? null : <ArrowRight aria-hidden="true" className="size-4" />}
        </Button>
      </form>
      <p className="mt-4 text-body-sm text-fg-muted">{t.foot}</p>
    </OnboardingShell>
  );
}
