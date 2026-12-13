/**
 * Route loading state for /help (V2-15 15-06; DESIGN §6.9): the real title at once, then a card in static blocks. The redirect decisions run in the
 * dashboard layout, which renders before this boundary.
 */
import { SettingsSkeleton } from "@/components/shell/skeletons/settings-skeleton";

export default function Loading() {
  return <SettingsSkeleton title="Help" fields={3} />;
}
