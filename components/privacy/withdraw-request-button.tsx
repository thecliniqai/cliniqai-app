"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { withdrawPrivacyRequest } from "@/features/privacy/actions";
import { useCommand } from "@/lib/commands/use-command";

/**
 * Withdraw a privacy request that is still received, or an erasure that is scheduled and has not run (V2-13 13-02; D-2). The requester or the owner
 * (the command refuses anyone else). Two steps on the same spot: "Withdraw", then "Confirm withdrawal" / "Keep"; one `privacy_request_withdraw`
 * command through `useCommand`. The page is read again on success.
 */
export function WithdrawRequestButton({ requestId, scheduled }: { requestId: string; scheduled: boolean }) {
  const router = useRouter();
  const withdraw = useCommand();
  const [confirming, setConfirming] = useState(false);
  const what = scheduled ? "erasure" : "request";

  const submitWithdrawal = async () => {
    const result = await withdraw.run((clientRequestId) => withdrawPrivacyRequest({ requestId }, clientRequestId));
    if (result.ok) {
      setConfirming(false);
      router.refresh();
    }
  };

  return (
    <div className="flex flex-col items-start gap-1">
      {confirming ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => setConfirming(false)} disabled={withdraw.pending}>
            Keep
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger-quiet"
            loading={withdraw.pending}
            requiresNetwork
            onClick={() => void submitWithdrawal()}
            data-testid={`privacy-withdraw-confirm-${requestId}`}
          >
            Confirm withdrawal
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => setConfirming(true)}
          aria-label={`Withdraw this ${what}`}
          data-testid={`privacy-withdraw-${requestId}`}
        >
          Withdraw
        </Button>
      )}
      {withdraw.error && (
        <p role="alert" className="text-label text-danger-fg">
          {withdraw.error.message}
        </p>
      )}
    </div>
  );
}
