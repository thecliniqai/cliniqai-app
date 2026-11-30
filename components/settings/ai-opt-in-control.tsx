"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import { Button } from "@/components/ui/button";
import { setAiOptIn } from "@/features/ai/opt-in-action";
import { AI_OPT_IN_BUTTON, AI_OPT_OUT_BUTTON } from "@/lib/integrations/ai/terms";

/** The owner's one-time opt-in and the opt-out (12B-02, D-9): one button each; the page is read again after the change. */
export function AiOptInControl({ enabled }: { enabled: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { guarded, dialog: reauthDialog } = useRecentAuth();

  const change = async (next: boolean) => {
    setBusy(true);
    setError(null);
    const result = await guarded(() => setAiOptIn({ enabled: next }));
    setBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    router.refresh();
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {enabled ? (
          <Button variant="secondary" onClick={() => void change(false)} loading={busy}>
            {AI_OPT_OUT_BUTTON}
          </Button>
        ) : (
          <Button onClick={() => void change(true)} loading={busy}>
            {AI_OPT_IN_BUTTON}
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-label text-danger-fg">
          {error}
        </p>
      ) : null}
      {reauthDialog}
    </div>
  );
}
