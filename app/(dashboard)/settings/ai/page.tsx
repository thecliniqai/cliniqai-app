import { AiPreviewChip, AiPreviewNote } from "@/components/clinical/ai-preview-chip";
import { AiOptInControl } from "@/components/settings/ai-opt-in-control";
import { Card, CardContent } from "@/components/ui/card";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { requireEntitlement } from "@/lib/entitlements/require-entitlement";
import { hasRole } from "@/lib/permissions";
import {
  AI_DISCLAIMER,
  AI_INTENDED_USE,
  AI_NOT_AVAILABLE,
  AI_OWNER_ONLY,
  AI_PATIENT_NOTICE,
  AI_SETTINGS_TITLE,
  AI_STATUS_OFF,
  AI_STATUS_ON,
  AI_TERMS,
  AI_TERMS_VERSION,
} from "@/lib/integrations/ai/terms";

export const metadata = {
  title: AI_SETTINGS_TITLE,
  description: "The clinic owner's opt-in to the AI Scribe preview.",
};

/**
 * The owner's AI opt-in page (12B-PLAN 12B-02, D-9; AI_STRATEGY §4.6 "Owner opt-in", §5.3; PO-21, PO-25, C48). Owner only. While the clinic holds
 * `ai.scribe` (the trial Preview, or an override) it shows the AI terms (version AI_TERMS_VERSION), the patient notice, the Preview chip and note,
 * the current state and one "I accept and turn on" / "Turn off". Without the entitlement (after the trial, PO-25 default) it says AI is not
 * available and offers nothing; the action and set_ai_opt_in refuse anyway. No price, meter or upsell (AI-02 copy grep).
 *
 * Not in the global navigation (12B-NOTES): an entitlement-dependent destination would need an entitlement read in the dashboard layout on every
 * page (09E R-13 keeps entitlements out of the session bootstrap). The owner reaches it from the scribe panel, which exists only while entitled.
 */
async function AiSettingsPage() {
  let ctx;
  try {
    ctx = await requireServiceContext();
  } catch (err) {
    await redirectIfTenantLocked(err);
    throw err;
  }
  if (!hasRole(ctx.roles, "owner")) {
    return (
      <Card className="max-w-2xl">
        <CardContent className="p-6">
          <h2 className="text-title-3 font-semibold">{AI_SETTINGS_TITLE}</h2>
          <p className="mt-1 text-label text-fg-muted">{AI_OWNER_ONLY}</p>
        </CardContent>
      </Card>
    );
  }

  const [entitled, settings] = await Promise.all([
    requireEntitlement("ai.scribe"),
    ctx.db.from("tenant_ai_settings").select("enabled, accepted_terms_version, accepted_at").eq("tenant_id", ctx.tenantId).maybeSingle(),
  ]);
  if (!entitled) {
    return (
      <Card className="max-w-2xl" data-testid="ai-settings-unavailable">
        <CardContent className="p-6">
          <h2 className="text-title-3 font-semibold">{AI_SETTINGS_TITLE}</h2>
          <p className="mt-1 text-label text-fg-muted">{AI_NOT_AVAILABLE}</p>
        </CardContent>
      </Card>
    );
  }
  const enabled = settings.data?.enabled === true;

  return (
    <div className="flex max-w-3xl flex-col gap-6 py-2" data-testid="ai-settings">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="text-title-2 font-semibold">{AI_SETTINGS_TITLE}</h1>
        <AiPreviewChip />
      </header>
      <AiPreviewNote />
      <p className="text-body">{AI_INTENDED_USE}</p>

      <section aria-labelledby="ai-terms-title" className="flex flex-col gap-3">
        <h2 id="ai-terms-title" className="text-title-3 font-semibold">
          Terms (version {AI_TERMS_VERSION})
        </h2>
        {AI_TERMS.map((t) => (
          <div key={t.heading} className="flex flex-col gap-1">
            <h3 className="text-label font-semibold">{t.heading}</h3>
            <p className="text-body">{t.body}</p>
          </div>
        ))}
        <p className="text-label font-semibold">{AI_DISCLAIMER}</p>
      </section>

      <section aria-labelledby="ai-notice-title" className="flex flex-col gap-1">
        <h2 id="ai-notice-title" className="text-title-3 font-semibold">
          Notice for patients
        </h2>
        <p className="text-body">{AI_PATIENT_NOTICE}</p>
      </section>

      <section aria-labelledby="ai-status-title" className="flex flex-col gap-2">
        <h2 id="ai-status-title" className="text-title-3 font-semibold">
          Status
        </h2>
        <p className="text-body" data-testid="ai-status">
          {enabled ? AI_STATUS_ON : AI_STATUS_OFF}
          {enabled && settings.data?.accepted_terms_version ? ` Terms ${settings.data.accepted_terms_version} accepted.` : ""}
        </p>
        <AiOptInControl enabled={enabled} />
      </section>
    </div>
  );
}

export default withPageAuth(AiSettingsPage);
