import React from "react";
import { Alert } from "@/components/ui/alert";
import { ERASED_BANNER, RESTRICTED_BANNER } from "@/features/privacy/schema";

/**
 * The banner at the top of a restricted patient's record (V2-13 13-02; D-10). Only the owner can open such a record (RLS), so only the owner sees it.
 * Present from the first paint, so it is not announced (`live="off"`).
 */
export function PrivacyRestrictedBanner({ erased }: { erased: boolean }) {
  return (
    <div data-testid="privacy-restricted-banner">
      <Alert tone="warning" live="off" title={erased ? "Erasure requested" : "Restricted record"}>
        {erased ? ERASED_BANNER : RESTRICTED_BANNER}
      </Alert>
    </div>
  );
}
