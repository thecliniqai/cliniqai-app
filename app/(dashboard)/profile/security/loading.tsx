/** Route loading state (V2-11 11-04): the page's redirect decisions run in the dashboard layout above this boundary. */
import { SettingsSkeleton } from "@/components/shell/skeletons/settings-skeleton";

export default function Loading() {
  return <SettingsSkeleton title="Sign-in and security" />;
}
