import { isPlausibleToken } from "@/features/sharing/public-links";
import { PublicPage, PublicStateCard } from "@/components/public/public-page";
import { RescheduleView } from "@/components/public/reschedule-view";

/**
 * `/reschedule/<token>`: the patient's self-service reschedule link (P0-04, ADR-0005 D3; only `appointment` tokens, single use). V2-11 11-05:
 * a server page (dynamic, so the response is `no-store`) that refuses a malformed token without any call, then the client view, which reads
 * the appointment and the slots from `/api/reschedule/<token>` and posts the new time there (unchanged route, unchanged fields: the clinic's
 * name and phone, the doctor's name and specialty, the current time, the free slots; nothing of the patient).
 */
export const dynamic = "force-dynamic";

export default async function PublicReschedulePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isPlausibleToken(token)) {
    return (
      <PublicPage>
        <PublicStateCard state="invalid" tone="danger" title="This link is not valid">
          This reschedule link is incomplete. Please check the address or contact the clinic.
        </PublicStateCard>
      </PublicPage>
    );
  }
  return <RescheduleView token={token} />;
}
