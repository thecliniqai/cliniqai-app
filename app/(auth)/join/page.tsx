import { Building2 } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getSessionClaims } from "@/lib/auth/tenant";
import { inviteTokenHash } from "@/features/staff/invite";
import { publicEnv } from "@/lib/env";
import { en } from "@/messages/en";
import { parseRoleSet } from "@/lib/permissions";
import { formatRoleList } from "@/features/staff/formatters";
import { JoinAcceptButton, JoinSetPasswordForm } from "./join-forms";
import { LegalLinks } from "@/components/legal/legal-links";

/**
 * `/join?token=…` (V2-05 05-07b; AUTH-06, AUTH_REDESIGN §3.2; styled on the V2-06 tokens in V2-11 11-03, R-31: plain links and forms only, so
 * it works in an in-app browser (WhatsApp, Gmail); after the password is set an install hint follows).
 *
 * GET has no side effect (link scanners open it): the page hashes the token and asks `peek_invitation` (anon) for the
 * status, the clinic's name, the roles (CLQ-19: every role the invitation grants, 000199) and a masked address; nothing is consumed or minted here. Then:
 *   - not pending (unknown, expired, revoked, used) → a fixed message;
 *   - signed in → "Accept invitation" (`acceptInvite` → `consume_invitation`: the session's confirmed address must be
 *     the invited one);
 *   - signed out → a set-password form for a new invitee (Turnstile + password; `acceptInviteWithPasswordAction`) and
 *     "Sign in to accept" for an existing account.
 * The token is never logged; the page is public (`lib/auth/public-paths.ts`).
 */
export const dynamic = "force-dynamic";

type Peek =
  | { status: "pending"; clinicName: string; roles: string[]; maskedEmail: string }
  | { status: "not_found" | "expired" | "revoked" | "used" | "incomplete" };

async function peek(token: string | undefined): Promise<Peek> {
  if (!token) return { status: "incomplete" };
  const hash = inviteTokenHash(token);
  if (hash === null) return { status: "not_found" };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("peek_invitation", { p_token_hash: hash });
  if (error || data === null || typeof data !== "object" || Array.isArray(data)) return { status: "not_found" };
  const d = data as Record<string, unknown>;
  if (d.status === "pending" && typeof d.clinic_name === "string" && typeof d.role === "string" && typeof d.masked_email === "string") {
    // Every role the invitation grants, in the fixed order (D10); the single `role` only when the set is absent or unreadable.
    const roles = parseRoleSet(d.roles) ?? parseRoleSet([d.role]) ?? [];
    return { status: "pending", clinicName: d.clinic_name, roles, maskedEmail: d.masked_email };
  }
  if (d.status === "expired" || d.status === "revoked" || d.status === "used") return { status: d.status };
  return { status: "not_found" };
}

/** V2-09d: the verified session claims (no Auth round trip); null when signed out or the session cannot be read. */
async function signedInEmail(): Promise<string | null> {
  try {
    return (await getSessionClaims()).email ?? "";
  } catch {
    return null;
  }
}

const M = en.auth.invite;

export default async function JoinClinicPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const raw = (await searchParams).token;
  const token = (Array.isArray(raw) ? raw[0] : raw)?.trim() || undefined;
  const invitation = await peek(token);
  const email = invitation.status === "pending" ? await signedInEmail() : null;

  return (
    <main className="min-h-app bg-canvas flex flex-col justify-center items-center px-4 py-6">
      <div className="w-full max-w-md bg-surface border border-border rounded-xl p-5 sm:p-8 space-y-6">
        <div className="text-center flex flex-col items-center">
          <div className="w-12 h-12 rounded-xl bg-accent-subtle border border-accent-border text-accent-fg flex items-center justify-center mb-4">
            <Building2 className="w-6 h-6" aria-hidden="true" />
          </div>
          <h1 className="font-display text-title-1 text-fg">{M.title}</h1>
          <p className="text-body-sm text-fg-muted mt-1.5 max-w-xs">{M.intro}</p>
        </div>

        {invitation.status !== "pending" ? (
          <p className="text-body text-fg text-center" role="status">
            {M[invitation.status]}
          </p>
        ) : (
          <div className="space-y-6">
            <dl className="rounded-lg border border-border bg-canvas p-4 text-body-sm space-y-2">
              <div className="flex justify-between gap-4">
                <dt className="text-fg-muted">Clinic</dt>
                <dd className="font-semibold text-fg text-right break-words">{invitation.clinicName}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-fg-muted">{invitation.roles.length > 1 ? "Roles" : "Role"}</dt>
                <dd className="font-semibold text-fg text-right" data-join-roles="">
                  {formatRoleList(invitation.roles) || "Staff member"}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-fg-muted">Invited address</dt>
                <dd className="font-semibold text-fg break-all">{invitation.maskedEmail}</dd>
              </div>
            </dl>

            {email !== null ? (
              <JoinAcceptButton token={token ?? ""} email={email} />
            ) : (
              <JoinSetPasswordForm token={token ?? ""} siteKey={publicEnv.NEXT_PUBLIC_TURNSTILE_SITE_KEY} />
            )}
          </div>
        )}
      </div>
      {/* CLQ-24: the public legal pages. */}
      <LegalLinks className="mt-4 w-full max-w-md" />
    </main>
  );
}
