/**
 * Route loading state of the AI settings page (12B-02; layout-matching, DESIGN §6.9).
 */
import { SettingsSkeleton } from "@/components/shell/skeletons/settings-skeleton";
import { AI_SETTINGS_TITLE } from "@/lib/integrations/ai/terms";

export default function Loading() {
  return <SettingsSkeleton title={AI_SETTINGS_TITLE} fields={3} />;
}
