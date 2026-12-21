import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

/**
 * The skeleton of one tab of an open patient record (V2-11 11-02, DESIGN §6.9): the header and the tab bar are already on screen (the record's layout),
 * so only the tab's body is drawn, in static blocks, announced once as "Loading".
 */
export function ProfileTabSkeleton() {
  return (
    <SkeletonRegion className="flex flex-col gap-3" label="Loading">
      <div data-route-skeleton="patient-tab" className="flex flex-col gap-3">
        <Skeleton shape="text" className="h-4 w-48" />
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} className="h-20 w-full" />
        ))}
      </div>
    </SkeletonRegion>
  );
}
