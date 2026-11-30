import { resolveServiceContext } from "@/lib/auth/context";
import { withPageAuth } from "@/lib/auth/page";
import { readTeamPage } from "@/features/staff/service";
import { TeamView } from "@/components/settings/team/team-view";
import { ChangedElsewhere } from "@/components/shell/changed-elsewhere";
import { Alert } from "@/components/ui/alert";
import type { Versions } from "@/lib/live/domains";

export const metadata = { title: "Team" };

/** V2-11 11-03: the Team settings page from one `team_page` read (members with status and last sign-in, pending invitations, versions). */
async function TeamSettingsPage() {
  const resolved = await resolveServiceContext("staff:invite");
  if (!resolved.ok) {
    return (
      <Alert tone="danger" live="alert">
        {resolved.error}
      </Alert>
    );
  }
  const team = await readTeamPage(resolved.ctx);
  if (!team.ok) {
    return (
      <Alert tone="danger" live="alert">
        {team.error.message}
      </Alert>
    );
  }
  return (
    <>
      <ChangedElsewhere domains={["settings"]} basis={(team.value.versions as Versions | null) ?? undefined} />
      <TeamView initial={team.value} />
    </>
  );
}

// A missing or revoked session in the loader redirects to /login (V2-05 05-11c), never a server error.
export default withPageAuth(TeamSettingsPage);
