/** Route loading state (V2-11 11-03): the Team page's list skeleton; the permission redirect runs in the segment's layout, above this boundary. */
import { ListSkeleton } from "@/components/shell/skeletons/list-skeleton";

export default function Loading() {
  return <ListSkeleton title="Team" rows={6} />;
}
