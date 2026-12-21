/**
 * Route loading state (CLQ-16): the missed-reminder list's skeleton (the segment's redirect decisions run in the dashboard layout).
 */
import { ListSkeleton } from "@/components/shell/skeletons/list-skeleton";

export default function Loading() {
  return <ListSkeleton title="Missed reminders" />;
}
