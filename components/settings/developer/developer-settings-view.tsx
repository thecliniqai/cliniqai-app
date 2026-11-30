"use client";

import React, { useState } from "react";
import { ApiAccess, ApiKeyItem, ApiScope, createApiKey, revokeApiKey, setApiEnabled } from "@/features/api-keys/actions";
import {
  WebhookSubscriptionItem,
  WebhookDeliveryLogItem,
  createWebhookSubscription,
  deleteWebhookSubscription,
  rotateWebhookSecret,
  testPingWebhook,
  listDeliveryLogs,
} from "@/features/webhooks/actions";
import { Switch } from "@/components/ui/switch";
import { ApiKeyTable } from "./api-key-table";
import { CreateApiKeyModal } from "./create-api-key-modal";
import { SingleRevealKeyModal } from "./single-reveal-key-modal";
import { RevokeKeyModal } from "./revoke-key-modal";
import { WebhookSubscriptionList } from "./webhook-subscription-list";
import { CreateWebhookModal } from "./create-webhook-modal";
import { WebhookDeliveryLogsDrawer } from "./webhook-delivery-logs-drawer";
import { reportClientError } from "@/lib/log/client";
import { useRecentAuth } from "@/components/auth/reauth-dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

export interface DeveloperSettingsViewProps {
  initialKeys: ApiKeyItem[];
  initialSubscriptions: WebhookSubscriptionItem[];
  initialApiAccess: ApiAccess;
}

/** A secret shown once: an API key at create, a webhook signing secret at create or rotate (12A-05, D-16). */
type Revealed = { kind: "key" | "webhook"; name: string; rawKey: string; note?: string };

export function DeveloperSettingsView({
  initialKeys,
  initialSubscriptions,
  initialApiAccess,
}: DeveloperSettingsViewProps) {
  // D-11 (V2-11 11-04): key and webhook changes ask for recent authentication; the dialog proves it and the call runs once more.
  const { guarded, dialog: reauthDialog } = useRecentAuth();

  // State: API Keys
  const [keys, setKeys] = useState<ApiKeyItem[]>(initialKeys);
  const [isCreateKeyOpen, setIsCreateKeyOpen] = useState(false);
  const [revealed, setRevealed] = useState<Revealed | null>(null);
  const [apiAccess, setApiAccess] = useState<ApiAccess>(initialApiAccess);
  const [apiAccessError, setApiAccessError] = useState<string | null>(null);
  const [isSwitching, setIsSwitching] = useState(false);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const [revokingKey, setRevokingKey] = useState<ApiKeyItem | null>(null);
  const [isKeyActionLoading, setIsKeyActionLoading] = useState(false);

  // State: Webhooks
  const [subscriptions, setSubscriptions] = useState<WebhookSubscriptionItem[]>(initialSubscriptions);
  const [isCreateWebhookOpen, setIsCreateWebhookOpen] = useState(false);
  const [isWebhookActionLoading, setIsWebhookActionLoading] = useState(false);
  const [deletingSub, setDeletingSub] = useState<WebhookSubscriptionItem | null>(null);

  // State: Delivery Logs Drawer
  const [activeDrawerSub, setActiveDrawerSub] = useState<WebhookSubscriptionItem | null>(null);
  const [drawerLogs, setDrawerLogs] = useState<WebhookDeliveryLogItem[]>([]);
  const [isDrawerLoading, setIsDrawerLoading] = useState(false);

  // Handlers: API Keys
  const handleGenerateKey = async (name: string, scopes: ApiScope[]) => {
    setIsKeyActionLoading(true);
    try {
      const res = await guarded(() => createApiKey(name, scopes));
      if (!res.success || !res.key) {
        throw new Error(res.error || "Failed to create API key.");
      }
      const { rawKey, ...item } = res.key;
      setRevealed({ kind: "key", name: item.name, rawKey });
      // The list keeps the last four characters only.
      setKeys((prev) => [item, ...prev]);
      setIsCreateKeyOpen(false);
    } finally {
      setIsKeyActionLoading(false);
    }
  };

  const handleConfirmRevokeKey = async (keyId: string) => {
    setIsKeyActionLoading(true);
    try {
      const res = await guarded(() => revokeApiKey(keyId));
      if (!res.success) {
        throw new Error(res.error || "Failed to revoke API key.");
      }

      setKeys((prev) =>
        prev.map((k) =>
          k.id === keyId ? { ...k, revokedAt: new Date().toISOString() } : k
        )
      );
      setRevokingKey(null);
    } finally {
      setIsKeyActionLoading(false);
    }
  };

  // Handlers: Webhooks
  const handleSaveWebhook = async (data: { endpointUrl: string; eventTypes: string[] }) => {
    setIsWebhookActionLoading(true);
    try {
      const res = await guarded(() => createWebhookSubscription(data));
      if (!res.success || !res.subscription) {
        throw new Error(res.error || "Failed to save webhook subscription.");
      }

      setSubscriptions((prev) => [res.subscription!, ...prev]);
      setIsCreateWebhookOpen(false);
      if (res.signingSecret) {
        setRevealed({ kind: "webhook", name: res.subscription.endpointUrl, rawKey: res.signingSecret });
      }
    } finally {
      setIsWebhookActionLoading(false);
    }
  };

  // 11-06 (M5): the delete is confirmed in an AlertDialog (was window.confirm).
  const handleDeleteWebhook = async (sub: WebhookSubscriptionItem) => {
    setDeletingSub(null);
    try {
      const res = await guarded(() => deleteWebhookSubscription(sub.id));
      if (res.success) {
        setSubscriptions((prev) => prev.filter((s) => s.id !== sub.id));
      }
    } catch (err) {
      reportClientError("webhooks.subscription_delete.failed", err);
    }
  };

  const handleOpenLogsDrawer = async (sub: WebhookSubscriptionItem) => {
    setActiveDrawerSub(sub);
    setIsDrawerLoading(true);
    try {
      const res = await listDeliveryLogs(sub.id);
      if (res.success) {
        setDrawerLogs(res.logs);
      }
    } finally {
      setIsDrawerLoading(false);
    }
  };

  const handleTestPing = async (subId: string) => {
    return await testPingWebhook(subId);
  };

  const handleRotateSecret = async (sub: WebhookSubscriptionItem) => {
    setRotatingId(sub.id);
    setRotateError(null);
    try {
      const res = await guarded(() => rotateWebhookSecret(sub.id));
      if (!res.success || !res.signingSecret) {
        setRotateError(res.error || "Failed to rotate the signing secret.");
        return;
      }
      const until = res.previousValidUntil ?? null;
      setSubscriptions((prev) =>
        prev.map((s) => (s.id === sub.id ? { ...s, secretLast4: res.signingSecret!.slice(-4), previousSecretValidUntil: until } : s))
      );
      setRevealed({
        kind: "webhook",
        name: sub.endpointUrl,
        rawKey: res.signingSecret,
        note: "The previous secret keeps working for 24 hours; deliveries carry both signatures until then.",
      });
    } finally {
      setRotatingId(null);
    }
  };

  const handleApiSwitch = async (enabled: boolean) => {
    setIsSwitching(true);
    setApiAccessError(null);
    try {
      const res = await guarded(() => setApiEnabled(enabled));
      if (!res.success) {
        setApiAccessError(res.error || "Failed to change the API setting.");
        return;
      }
      setApiAccess((prev) => ({ ...prev, enabled: Boolean(res.enabled) }));
    } finally {
      setIsSwitching(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* Page Header (06-UI-SPEC.md §1.1) */}
      <div>
        <h1 className="text-2xl sm:text-3xl font-semibold text-fg tracking-tight">
          Developer Settings
        </h1>
        <p className="text-sm text-fg-muted mt-1.5 leading-relaxed">
          Manage tenant-scoped API keys, outgoing webhook subscriptions, and external developer integrations.
        </p>
      </div>

      {/* The clinic's API switch (12A-05, C-3): owner only; every key of the clinic is refused while it is off. */}
      <section id="api-access" aria-labelledby="api-access-heading" className="rounded-xl border border-border bg-surface shadow-theme-xs p-6 space-y-2">
        <h2 id="api-access-heading" className="text-xl font-semibold text-fg tracking-tight">
          Voice-bot API
        </h2>
        <p className="text-sm text-fg-muted">
          When on, keys of this clinic can read free slots, book, reschedule and cancel appointments, and look up patients by mobile
          number. No clinical data is reachable.
        </p>
        {apiAccess.canChange ? (
          <Switch
            label={apiAccess.enabled ? "API on for this clinic" : "API off for this clinic"}
            checked={apiAccess.enabled}
            disabled={isSwitching}
            onCheckedChange={(v) => handleApiSwitch(v === true)}
          />
        ) : (
          <p className="text-sm font-medium text-fg" data-testid="api-access-state">
            {apiAccess.enabled ? "The API is on for this clinic." : "The API is off for this clinic."} Only the clinic owner can change this.
          </p>
        )}
        {apiAccessError ? (
          <p role="alert" className="text-sm text-danger-fg">
            {apiAccessError}
          </p>
        ) : null}
      </section>

      {/* Primary Section 1: API keys */}
      <ApiKeyTable
        keys={keys}
        onCreateKey={() => setIsCreateKeyOpen(true)}
        onRevokeKey={(key) => setRevokingKey(key)}
      />

      {/* Secondary Section 2: Webhook Subscriptions (32px section rhythm) */}
      <WebhookSubscriptionList
        subscriptions={subscriptions}
        onAddEndpoint={() => setIsCreateWebhookOpen(true)}
        onDeleteSubscription={setDeletingSub}
        onViewLogs={handleOpenLogsDrawer}
        onTestPing={handleTestPing}
        onRotateSecret={handleRotateSecret}
        rotatingId={rotatingId}
      />
      {rotateError ? (
        <p role="alert" className="text-sm text-danger-fg -mt-6">
          {rotateError}
        </p>
      ) : null}

      <AlertDialog open={Boolean(deletingSub)} onOpenChange={(open) => (open ? undefined : setDeletingSub(null))}>
        <AlertDialogContent>
          <AlertDialogTitle>Delete webhook endpoint?</AlertDialogTitle>
          <AlertDialogDescription>
            Deliveries to <span className="font-semibold text-fg break-all">{deletingSub?.endpointUrl}</span> stop at once.
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep endpoint</AlertDialogCancel>
            <AlertDialogAction onClick={() => deletingSub && void handleDeleteWebhook(deletingSub)}>Delete endpoint</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Modal 1: Create Key Input Dialog */}
      <CreateApiKeyModal
        isOpen={isCreateKeyOpen}
        onClose={() => setIsCreateKeyOpen(false)}
        onSubmit={handleGenerateKey}
        isLoading={isKeyActionLoading}
      />

      {/* Modal 2: a secret shown once (API key, or webhook signing secret) */}
      <SingleRevealKeyModal
        isOpen={Boolean(revealed)}
        onClose={() => setRevealed(null)}
        keyDetails={revealed}
        title={revealed?.kind === "webhook" ? "Webhook signing secret" : "API key created"}
        secretLabel={revealed?.kind === "webhook" ? "Signing secret" : "API key"}
        note={revealed?.note}
      />

      {/* Modal 3: Key Revocation Confirmation */}
      <RevokeKeyModal
        isOpen={Boolean(revokingKey)}
        onClose={() => setRevokingKey(null)}
        onConfirm={handleConfirmRevokeKey}
        apiKey={revokingKey}
        isLoading={isKeyActionLoading}
      />

      {/* Modal 4: Add Webhook Endpoint */}
      <CreateWebhookModal
        isOpen={isCreateWebhookOpen}
        onClose={() => setIsCreateWebhookOpen(false)}
        onSubmit={handleSaveWebhook}
        isLoading={isWebhookActionLoading}
      />

      {/* Drawer 1: Webhook Delivery Logs Slide-Over (480px) */}
      <WebhookDeliveryLogsDrawer
        open={Boolean(activeDrawerSub)}
        onClose={() => setActiveDrawerSub(null)}
        subscription={activeDrawerSub}
        logs={drawerLogs}
        isLoading={isDrawerLoading}
      />

      {reauthDialog}
    </div>
  );
}
