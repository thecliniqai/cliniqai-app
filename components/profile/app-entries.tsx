"use client";

import { Download, ExternalLink, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { installEntryLabel, runInstallAction } from "@/components/shell/install-entry";
import { useUpdateCheck } from "@/components/shell/use-update-check";
import { useInstallMode } from "@/lib/pwa/install";
import { currentPageDeploymentId } from "@/lib/pwa/session-status";
import { useHydrated } from "@/lib/hooks/use-hydrated";

/**
 * Profile > App (V2-11 11-05; PWA_STRATEGY :473, the 06 hand-off): "Install app" (or "Open in Chrome" / "Open in Safari") when this device has
 * an install path (hidden when installed, standalone or not installable; `installEntryLabel`), and "Check for updates" with the running version
 * (`useUpdateCheck`: the worker's `update()` and the deployment check; the update toast, "You're on the latest version", or the failed-check
 * text). No call on render.
 */
export function AppEntries() {
  const mode = useInstallMode();
  const installLabel = installEntryLabel(mode);
  const { checking, check } = useUpdateCheck();
  const hydrated = useHydrated();
  const version = hydrated ? currentPageDeploymentId() : null;

  return (
    <section aria-labelledby="profile-app" className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4 sm:p-5" data-profile-app="">
      <div>
        <h2 id="profile-app" className="text-title-3 text-fg">
          App
        </h2>
        <p className="mt-0.5 text-body-sm text-fg-muted">Install CliniQ on this device and keep it up to date.</p>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {installLabel && (
          <Button
            type="button"
            variant="secondary"
            data-install-entry={mode}
            startIcon={mode === "open-in-chrome" || mode === "open-in-safari" ? <ExternalLink aria-hidden="true" /> : <Download aria-hidden="true" />}
            onClick={() => runInstallAction(mode)}
          >
            {installLabel}
          </Button>
        )}
        <Button
          type="button"
          variant="secondary"
          data-check-updates=""
          loading={checking}
          startIcon={<RefreshCw aria-hidden="true" />}
          onClick={() => void check()}
        >
          Check for updates
        </Button>
      </div>
      {version && <p className="text-label text-fg-muted" data-app-version="">Version {version}</p>}
    </section>
  );
}
