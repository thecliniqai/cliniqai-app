/** Route loading state (V2-11 11-03): settings skeleton; the permission redirect runs in the segment's layout, above this boundary. */
import { SettingsSkeleton } from "@/components/shell/skeletons/settings-skeleton";

export default function Loading() {
  return <SettingsSkeleton title="Schedules" fields={4} />;
}
