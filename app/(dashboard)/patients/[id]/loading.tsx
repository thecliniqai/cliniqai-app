/**
 * Tab loading state of the patient record (V2-11 11-02, DESIGN §6.9): under the record's layout (header and tabs already drawn; its not-found decision ran
 * above this boundary, so a 404 keeps its status code), only the tab's body is a skeleton.
 */
import { ProfileTabSkeleton } from "@/components/patients/profile/tab-skeleton";

export default function Loading() {
  return <ProfileTabSkeleton />;
}
