import type { SupabaseClient } from "@supabase/supabase-js";
import { Card, CardContent } from "@/components/ui/card";
import { requireServiceContext } from "@/lib/auth/context";
import { redirectIfTenantLocked, withPageAuth } from "@/lib/auth/page";
import { PRODUCT_NAME } from "@/lib/design/brand";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";
import { guidesForRoles } from "./guides";
import { NO_SUPPORT, supportLinks, type SupportLinks } from "./support-links";

export const metadata = {
  title: "Help",
  description: "Quick guides for your role, the support contact and the UAT feedback channel.",
};

/**
 * The read of `public.help_support()` (000206): SECURITY DEFINER, signed-in active members only, the three support fields and nothing
 * else. Called on the member's own JWT client. Typed loosely until the lead regenerates types/database.ts after the PR-3 merge
 * (the function is not in the committed types yet). A failed call is logged by tag and the page shows "not set".
 */
async function readSupport(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: SupabaseClient<any, any, any>,
): Promise<SupportLinks> {
  const { data, error } = await db.rpc("help_support");
  if (error) {
    log.error({ event: "help.support.failed", code: errorTag(error), requestId: await getRequestId() });
    return NO_SUPPORT;
  }
  return supportLinks(data);
}

/**
 * In-app help (V2-15 15-06, D-10; roadmap §17.1 "Product and operations"): the quick guide for each of the member's roles, the
 * platform's support contact and the UAT feedback link (both set by the platform admin, `platform.set_support_settings`). Every
 * member of an active clinic; no clinic or patient data on the page.
 */
async function HelpPage() {
  let ctx;
  try {
    ctx = await requireServiceContext();
  } catch (err) {
    await redirectIfTenantLocked(err);
    throw err;
  }
  const guides = guidesForRoles(ctx.roles);
  const support = await readSupport(ctx.db);

  return (
    <div className="flex max-w-3xl min-w-0 flex-col gap-6 py-2" data-testid="help-page">
      <header className="flex flex-col gap-1">
        <h1 className="text-title-1 font-semibold text-fg">Help</h1>
        <p className="text-body-sm text-fg-muted">Short guides for your work in {PRODUCT_NAME}, and how to reach us.</p>
      </header>

      <section aria-labelledby="help-support-title" data-testid="help-support">
        <Card>
          <CardContent className="flex flex-col gap-3 p-5">
            <h2 id="help-support-title" className="text-title-3 font-semibold text-fg">
              Support and feedback
            </h2>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-[max-content_1fr]">
              <dt className="text-label text-fg-muted">E-mail</dt>
              <dd className="min-w-0 break-words text-body text-fg" data-support-email="">
                {support.email ? (
                  <a className="font-medium text-accent underline-offset-2 hover:underline" href={support.email.href}>
                    {support.email.text}
                  </a>
                ) : (
                  <span className="text-fg-muted">Not set yet</span>
                )}
              </dd>
              <dt className="text-label text-fg-muted">Phone</dt>
              <dd className="text-body text-fg tabular-nums" data-support-phone="">
                {support.phone ? (
                  <a className="font-medium text-accent underline-offset-2 hover:underline" href={support.phone.href}>
                    {support.phone.text}
                  </a>
                ) : (
                  <span className="text-fg-muted">Not set yet</span>
                )}
              </dd>
              <dt className="text-label text-fg-muted">UAT feedback</dt>
              <dd className="min-w-0 text-body text-fg" data-support-feedback="">
                {support.feedback ? (
                  <a
                    className="font-medium text-accent underline-offset-2 hover:underline"
                    href={support.feedback.href}
                    {...(support.feedback.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                  >
                    {support.feedback.label}
                    {support.feedback.external && <span className="sr-only"> (opens in a new tab)</span>}
                  </a>
                ) : (
                  <span className="text-fg-muted">Not set yet</span>
                )}
              </dd>
            </dl>
            <p className="text-body-sm text-fg-muted">
              Tell us what you were trying to do, what happened, which screen and roughly when. Never send passwords, codes or
              patient details.
            </p>
          </CardContent>
        </Card>
      </section>

      {guides.map((guide) => (
        <section key={guide.id} aria-labelledby={`help-guide-${guide.id}`} data-help-guide={guide.id}>
          <Card>
            <CardContent className="flex flex-col gap-3 p-5">
              <div className="flex flex-col gap-1">
                <h2 id={`help-guide-${guide.id}`} className="text-title-3 font-semibold text-fg">
                  Quick guide: {guide.title}
                </h2>
                <p className="text-body-sm text-fg-muted">{guide.summary}</p>
              </div>
              <ol className="flex list-decimal flex-col gap-2 pl-5 text-body text-fg marker:text-fg-muted">
                {guide.steps.map((step) => (
                  <li key={step} className="max-w-[72ch]">
                    {step}
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
        </section>
      ))}
    </div>
  );
}

// A missing or revoked session in the loader redirects to /login, never a server error.
export default withPageAuth(HelpPage);
