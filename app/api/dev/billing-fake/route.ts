import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { TEST_CLOCK_TIERS } from "@/lib/env";
import { serverEnv } from "@/lib/env-server";
import { setTestNow, testClockAllowed } from "@/lib/billing/clock";
import { FakeBillingProvider } from "@/lib/billing/fake-provider";
import { getFakeBillingProvider } from "@/lib/billing";
import { BillingProviderError, PROVIDER_ID_PATTERN } from "@/lib/billing/provider";
import { timedRoute } from "@/lib/observability/server-timing";

/**
 * The Fake billing provider's control surface (V2-13b 13B-01, D-2, D-3; threat T-13B-05). Exists only when BILLING_PROVIDER=fake AND
 * the tier is a local one (development, test, e2e, ci) AND the billing clock override is compiled into this build; everywhere else
 * every call is a plain 404 with an empty body (the env schema also refuses `fake` in production). No session and no database: it
 * moves only the in-process Fake (and the billing clock), which the e2e lane drives:
 *   {action: "create", planId, startAt?, tenantId}         → a `created` subscription (what the owner's Start trial will do, 13B-02)
 *   {action: "authenticate", subscriptionId, method?}      → mandate authorised; returns the webhook event to sign and post
 *   {action: "charge", subscriptionId, success}            → a debit (success / failure, the fourth failure halts)
 *   {action: "revoke", subscriptionId}                     → mandate revoked from the UPI app
 *   {action: "set_now", at: ISO | null}                    → the billing clock (TEST_NOW)
 *   {action: "register_offer", offerId, amountPaise, cycles} → a Dashboard flat offer (13B-06; Razorpay has no create-offer API)
 *   {action: "dashboard_refund", paymentId, amountPaise}   → a refund made by hand in the Dashboard (13B-07; reconcile imports it)
 *   {action: "reset"}                                      → empty Fake
 * Events come back unsigned (`{eventId, body}`): the caller signs them with its own webhook secret and posts them to
 * /api/webhooks/razorpay, so the webhook path the e2e exercises is the real one.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store" } as const;
const subscriptionId = z.string().regex(PROVIDER_ID_PATTERN);

const Body = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("create"),
      planId: z.string().regex(PROVIDER_ID_PATTERN),
      startAt: z.number().int().positive().optional(),
      tenantId: z.string().uuid(),
    })
    .strict(),
  z.object({ action: z.literal("authenticate"), subscriptionId, method: z.enum(["upi", "card"]).optional() }).strict(),
  // 13B-02 (D-19): the Fake checkout modal's approval: authenticates and answers what Razorpay's `handler` receives.
  z.object({ action: z.literal("checkout_authorize"), subscriptionId, method: z.enum(["upi", "card"]).optional() }).strict(),
  z.object({ action: z.literal("charge"), subscriptionId, success: z.boolean() }).strict(),
  z.object({ action: z.literal("revoke"), subscriptionId }).strict(),
  z.object({ action: z.literal("set_now"), at: z.string().datetime({ offset: true }).nullable() }).strict(),
  z
    .object({
      action: z.literal("register_offer"),
      offerId: z.string().regex(PROVIDER_ID_PATTERN),
      amountPaise: z.number().int().positive(),
      cycles: z.number().int().positive().nullable(),
    })
    .strict(),
  z
    .object({ action: z.literal("dashboard_refund"), paymentId: z.string().regex(PROVIDER_ID_PATTERN), amountPaise: z.number().int().positive() })
    .strict(),
  z.object({ action: z.literal("reset") }).strict(),
]);

function notFound(): NextResponse {
  return new NextResponse(null, { status: 404, headers: NO_STORE });
}

function enabled(): boolean {
  try {
    const env = serverEnv();
    return env.BILLING_PROVIDER === "fake" && TEST_CLOCK_TIERS.includes(env.APP_ENV) && testClockAllowed();
  } catch {
    return false;
  }
}

async function handlePost(request: NextRequest): Promise<NextResponse> {
  if (!enabled()) return notFound();
  const fake = getFakeBillingProvider();
  if (!fake) return notFound();

  let parsed;
  try {
    parsed = Body.safeParse(await request.json());
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400, headers: NO_STORE });
  }
  if (!parsed.success) return NextResponse.json({ error: "bad_request" }, { status: 400, headers: NO_STORE });
  const body = parsed.data;

  try {
    switch (body.action) {
      case "create": {
        const sub = await fake.createSubscription({
          planId: body.planId,
          startAt: body.startAt,
          totalCount: 120,
          customerNotify: false,
          notes: { tenant_id: body.tenantId, subject: "base" },
        });
        return NextResponse.json({ subscriptionId: sub.id, status: sub.status }, { headers: NO_STORE });
      }
      case "authenticate":
        return NextResponse.json(fake.authenticate(body.subscriptionId, body.method), { headers: NO_STORE });
      case "checkout_authorize": {
        const authEvent = fake.authenticate(body.subscriptionId, body.method);
        // An immediate-start subscription (repeat owner, re-purchase, past due change): Razorpay's authorisation IS the first
        // charge; the Fake charges it at once so the provider state matches (13B-05).
        const sub = await fake.fetchSubscription(body.subscriptionId);
        if (sub.start_at !== null && sub.start_at <= sub.created_at) fake.charge(body.subscriptionId, true);
        const paymentId = (JSON.parse(authEvent.body) as { payload?: { payment?: { entity?: { id?: string } } } }).payload?.payment?.entity?.id;
        const signature = paymentId ? fake.checkoutSignature(paymentId, body.subscriptionId) : null;
        if (!paymentId || !signature) return NextResponse.json({ error: "not_configured" }, { status: 409, headers: NO_STORE });
        return NextResponse.json(
          { razorpay_payment_id: paymentId, razorpay_subscription_id: body.subscriptionId, razorpay_signature: signature },
          { headers: NO_STORE },
        );
      }
      case "charge":
        return NextResponse.json(fake.charge(body.subscriptionId, body.success), { headers: NO_STORE });
      case "revoke":
        return NextResponse.json(fake.revoke(body.subscriptionId), { headers: NO_STORE });
      case "set_now":
        setTestNow(body.at === null ? null : new Date(body.at));
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      case "register_offer":
        fake.registerOffer(body.offerId, { amountPaise: body.amountPaise, cycles: body.cycles });
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
      case "dashboard_refund":
        return NextResponse.json(fake.dashboardRefund(body.paymentId, body.amountPaise), { headers: NO_STORE });
      case "reset":
        FakeBillingProvider.reset();
        return NextResponse.json({ ok: true }, { headers: NO_STORE });
    }
  } catch (error) {
    const code = error instanceof BillingProviderError ? error.code : "error";
    return NextResponse.json({ error: code }, { status: 409, headers: NO_STORE });
  }
}

export const POST = timedRoute(handlePost);
