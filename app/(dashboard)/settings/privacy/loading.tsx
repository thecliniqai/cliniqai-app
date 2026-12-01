/**
 * Route loading state of the privacy requests page (V2-13 13-02; layout-matching, DESIGN §6.9).
 */
import { SettingsSkeleton } from "@/components/shell/skeletons/settings-skeleton";
import { PRIVACY_SETTINGS_TITLE } from "@/features/privacy/schema";

export default function Loading() {
  return <SettingsSkeleton title={PRIVACY_SETTINGS_TITLE} fields={4} />;
}
