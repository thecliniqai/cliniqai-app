/**
 * Route loading state (V2-10 10-05; layout-matching as 09E-06, R-9, DESIGN §6.9). Safe here: the permission redirect runs in this segment's layout, which
 * renders before this boundary, so a role redirect keeps its status code.
 */
import { ListSkeleton } from "@/components/shell/skeletons/list-skeleton";

export default function Loading() {
  return <ListSkeleton title="Collections" />;
}
