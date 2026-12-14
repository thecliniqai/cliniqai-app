import "server-only";

import { CalendarClock } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { readBillingOverview } from "@/features/subscriptions/queries";
import { formatINR } from "@/lib/money/format";
import { serverEnv } from "@/lib/env-server";
import { formatIstDateTime } from "@/components/subscription/access-page-shell";
import { CheckPaymentStatusButton, PayNowButton } from "@/components/subscription/pay-now";
import { hasRole, type RoleSet } from "@/lib/permissions";
import { en } from "@/messages/en";

function istDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });
}

/**
 * CLQ-23 (SUB §6.1 "past_due: full, with a persistent banner"; §6.3 T3/T4): owner and admin, on every dashboard page while the clinic is
 * past due (its EFFECTIVE state, so it shows even when the lifecycle job is late). The amount is the price the pay-now checkout
 * charges (my_billing_overview `price`, never a constant). The owner pays here (a new subscription with an immediate first charge;
 * the old one is cancelled once it succeeds, SUB §8.2); an admin can check the payment status and is told to ask the owner (DR7).
 * The grace −2 / −1 day reminders are the owner's emails (billing.notify, notices `grace_2d` / `grace_1d`).
 *
 * Rendered by the (dashboard) layout inside a Suspense boundary (it never delays the page) and only for `clinic:manage` roles, so
 * no other role pays for its read. RLS limits `my_billing_overview` to owner/admin of the active clinic (NULL otherwise).
 */
export async function PaymentDueBanner({ roles }: { roles: RoleSet }) {
  const overview = await readBillingOverview(await createClient());
  if (!overview || overview.status !== "past_due" || !overview.price) return null;
  const t = en.subscription.payment_due;
  const amount = formatINR(overview.price.chargePaise);
  const base = formatINR(overview.price.basePaise);
  const until = overview.accessEndsAt ? formatIstDateTime(overview.accessEndsAt) : null;
  const text = (overview.pastDueSince ? t.body.replace("{due}", istDate(overview.pastDueSince)) : t.body_no_due)
    .replace("{amount}", amount)
    .replace("{base}", base)
    .replace("{until}", until ?? "the end of the grace period");
  const isOwner = hasRole(roles, "owner");
  const provider = serverEnv().BILLING_PROVIDER === "fake" ? "fake" : "razorpay";
  return (
    // The Banner primitive's `past-due` tone (DESIGN_SYSTEM §6.8), laid out in two rows so the two actions wrap at 360 px (the
    // primitive keeps its action on one unshrinkable line).
    <section
      aria-labelledby="payment-due-title"
      data-testid="payment-due-banner"
      data-banner="past-due"
      className="w-full space-y-2 bg-(--banner-past-due-bg) px-4 py-3 text-body-sm text-(--banner-past-due-fg)"
    >
      <div className="flex items-start gap-2">
        <CalendarClock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <p className="min-w-0">
          <span id="payment-due-title" className="font-semibold">
            {t.title}.
          </span>{" "}
          <span data-testid="payment-due-text">{text}</span>
          {isOwner ? null : <span className="block">{t.owner_only}</span>}
        </p>
      </div>
      <div className="flex flex-wrap items-start gap-2 pl-6">
        {isOwner ? (
          <PayNowButton provider={provider} mode="change_method" label={t.pay_now} testId="banner-pay-now" messagesId="banner-pay" size="sm" />
        ) : null}
        <CheckPaymentStatusButton testId="banner-check-status" messagesId="banner-check" size="sm" />
      </div>
    </section>
  );
}
