"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { en } from "@/messages/en";
import { platformMfaConfirmAction, platformMfaStartAction, platformMfaVerifyAction, type PlatformMfaResult } from "./mfa";

/**
 * V2-13c 13C-01 (D-3): the MFA page's one panel. An admin with a factor and an aal1 session enters a code first; then, while
 * fewer than two factors are verified, enrols the next one ("Phone", then "Backup"). Each success refreshes the server page,
 * which opens the portal once the session is aal2 with two factors.
 */
export function PlatformMfaPanel({ aal, verifiedFactors }: { aal: "aal1" | "aal2"; verifiedFactors: number }) {
  const t = en.platform.mfa;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [enrolment, setEnrolment] = useState<{ factorId: string; qrCode: string; secret: string; name: string } | null>(null);

  const needsVerify = verifiedFactors > 0 && aal !== "aal2";
  const message = (res: Extract<PlatformMfaResult, { ok: false }>) => {
    setNeedsSignIn(res.code === "recent_auth_required");
    return res.code === "invalid_code" ? t.wrong_code : res.code === "recent_auth_required" && res.message ? res.message : t.failed;
  };

  const run = (fn: () => Promise<void>) =>
    startTransition(async () => {
      setError(null);
      try {
        await fn();
      } catch {
        setError(t.failed);
      }
    });

  const onVerify = (event: React.FormEvent) => {
    event.preventDefault();
    run(async () => {
      const res = await platformMfaVerifyAction({ code });
      if (!res.ok) return setError(message(res));
      setCode("");
      router.refresh();
    });
  };

  const onStart = () =>
    run(async () => {
      const res = await platformMfaStartAction();
      if (!res.ok) return setError(message(res));
      setEnrolment({ factorId: res.factorId, qrCode: res.qrCode, secret: res.secret, name: res.name });
    });

  const onConfirm = (event: React.FormEvent) => {
    event.preventDefault();
    if (!enrolment) return;
    run(async () => {
      const res = await platformMfaConfirmAction({ factorId: enrolment.factorId, code });
      if (!res.ok) return setError(message(res));
      setEnrolment(null);
      setCode("");
      router.refresh();
    });
  };

  return (
    <section className="space-y-4" data-platform-mfa>
      <p className="text-body-sm text-fg-muted">{t.factors.replace("{count}", String(verifiedFactors))}</p>
      {error ? (
        <Alert tone="danger" live="alert">
          {error}{" "}
          {needsSignIn ? (
            <a href="/login?next=%2Fplatform" className="underline">
              {t.sign_in_again}
            </a>
          ) : null}
        </Alert>
      ) : null}
      {needsVerify ? (
        <form onSubmit={onVerify} className="space-y-3" data-platform-mfa-verify>
          <h2 className="text-title-3 font-semibold">{t.verify_title}</h2>
          <p>{t.verify_body}</p>
          <label className="block space-y-1">
            <span className="text-body-sm font-medium">{t.code}</span>
            <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <Button type="submit" loading={pending}>
            {t.verify}
          </Button>
        </form>
      ) : enrolment ? (
        <form onSubmit={onConfirm} className="space-y-3" data-platform-mfa-enrol>
          <h2 className="text-title-3 font-semibold">{verifiedFactors === 0 ? t.enrol_title_first : t.enrol_title_second}</h2>
          <p>{t.enrol_body}</p>
          {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL SVG from GoTrue; next/image adds nothing here */}
          <img src={enrolment.qrCode} alt={t.qr_alt} width={176} height={176} className="rounded-md border border-border bg-surface" />
          <p className="text-body-sm">
            {t.key}: <code className="break-all" data-platform-mfa-secret>{enrolment.secret}</code>
          </p>
          <label className="block space-y-1">
            <span className="text-body-sm font-medium">{t.code}</span>
            <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          <Button type="submit" loading={pending}>
            {t.turn_on}
          </Button>
        </form>
      ) : (
        <div className="space-y-3">
          <h2 className="text-title-3 font-semibold">{verifiedFactors === 0 ? t.enrol_title_first : t.enrol_title_second}</h2>
          <Button onClick={onStart} loading={pending}>
            {t.start}
          </Button>
        </div>
      )}
    </section>
  );
}
