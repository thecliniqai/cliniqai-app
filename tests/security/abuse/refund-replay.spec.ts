/**
 * V2-14 14-04 step 3 (plan 14-04; SUB §14.7; T-13B-09 double refund, T-13C-01 platform actor, T-13C-06 step-up): refund abuse on the local
 * stack with the in-process Fake, the real webhook route, runner and refund handler, and real GoTrue sessions. Already covered elsewhere
 * (not repeated): the provider answer lost and the job retried (tests/billing/refund-webhooks-db.spec.ts T-13B-09), the Dashboard refund
 * import and its replay (same file), one refund per request id and the aal2-without-step-up refusal (platform_coupon_reads.test.sql, with
 * simulated claims).
 *
 * Gaps covered here:
 * - a refund job run again after it settled makes no second provider refund and no second credit note;
 * - concurrent refunds over the cap: ten sessions at once (the job path and the admin path with distinct request ids) never refund more
 *   than was captured;
 * - an aal1 platform admin (two verified factors, signed in with a password only): the portal action answers forbidden and the RPC is
 *   refused through PostgREST with that real session; nothing is written;
 * - a clinic session (the clinic's own owner) and anon cannot reach the refund RPCs through PostgREST.
 * Synthetic data only; secrets are generated per run.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => state.client };
});
vi.mock("next/headers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/headers")>();
  return {
    ...actual,
    cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {}, delete: () => {} }),
    headers: async () => new Headers({ "x-forwarded-for": "2001:db8::14" }),
  };
});

import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { refundPaymentAction } from "@/features/platform/actions";
import { FakeBillingProvider } from "@/lib/billing/fake-provider";
import { trialAnchor } from "@/lib/billing/lifecycle";
import { publicEnv } from "@/lib/env";
import { runJobs } from "@/lib/jobs/internal/runner";
import { BILLING_REFUND_KIND, createBillingRefundHandler } from "@/lib/jobs/internal/handlers/billing-refund";
import type { ClaimedJob, JobContext } from "@/lib/jobs/internal/types";
import { browserLikeClient } from "../../helpers/auth-flows";
import { getAdminClient } from "../../helpers/supabase-admin";
import { psql, psqlAsync } from "../../helpers/sql";
import { createUnlinkedUser, seededUserPassword, seedTenantWithOwner, standardPlanPriceId, type SeededTenant } from "../../helpers/tenants";
import { totpCode } from "../../helpers/totp";
import { cleanupBilling, postWebhook, runSync, sql1, storeProviderSubscription, testWebhookSecret } from "../../billing/billing-webhook-helpers";

const WORKER = `spec-abuse-refund-${Date.now().toString(36)}`;
const SECRET = testWebhookSecret();
const T0 = new Date();
const START_AT = Math.floor(trialAnchor(T0.getTime(), 14) / 1000);
let clock = T0;
const now = () => clock;
const fake = new FakeBillingProvider({ now, webhookSecret: SECRET });

let owner: SeededTenant;
let clinic = "";
let subscriptionId = "";
let providerPayment = "";
let paymentRowId = "";
let adminId = "";
let adminEmail = "";
let rpcAdminId = "";

const ctx = (): JobContext => ({ db: getAdminClient() as never, signal: new AbortController().signal, now });
const job = (refundId: string): ClaimedJob => ({
  id: "00000000-0000-4000-8000-000000000141",
  kind: BILLING_REFUND_KIND,
  tenantId: null,
  payload: { refund_id: refundId },
  attempts: 1,
  maxAttempts: 8,
  leaseToken: "00000000-0000-4000-8000-000000000142",
  runAt: new Date().toISOString(),
});
const refundRows = () => Number(sql1(`select count(*) from billing_internal.saas_refunds where tenant_id = '${clinic}'`));
const heldPaise = () =>
  Number(sql1(`select coalesce(sum(amount_paise), 0) from billing_internal.saas_refunds where tenant_id = '${clinic}' and status in ('requested', 'processed')`));
const creditNotes = () => Number(sql1(`select count(*) from public.saas_invoices where tenant_id = '${clinic}' and doc_type = 'credit_note'`));

/** A platform admin with two verified TOTP factors (the portal's requirement), then a FRESH password-only session: aal1. */
async function aal1PlatformAdmin() {
  const user = await createUnlinkedUser();
  adminId = user.userId;
  adminEmail = user.userEmail;
  psql(`insert into public.platform_admins (user_id) values ('${user.userId}')`);
  for (const [i, name] of ["Phone", "Backup"].entries()) {
    const { data, error } = await user.client.auth.mfa.enroll({ factorType: "totp", friendlyName: name });
    if (error || !data) throw new Error(`enrol failed: ${error?.message}`);
    // Two codes from two different windows: GoTrue refuses a code it has seen.
    const { error: verifyError } = await user.client.auth.mfa.challengeAndVerify({ factorId: data.id, code: totpCode(data.totp.secret, Date.now(), i) });
    if (verifyError) throw new Error(`verify failed: ${verifyError.message}`);
  }
  expect(psql(`select count(*) from auth.mfa_factors where user_id = '${user.userId}' and status = 'verified'`)[0]).toBe("2");
  const { client } = browserLikeClient();
  const { error } = await client.auth.signInWithPassword({ email: user.userEmail, password: seededUserPassword() });
  if (error) throw new Error(`sign-in failed: ${error.message}`);
  const { data: aal } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
  expect(aal?.currentLevel).toBe("aal1");
  expect(aal?.nextLevel).toBe("aal2");
  return client;
}

beforeAll(async () => {
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", SECRET);
  psql("update public.platform_settings set supplier_gstin = coalesce(supplier_gstin, '29AAACC1206D1ZC'), supplier_state = coalesce(supplier_state, '29')");
  owner = await seedTenantWithOwner(`Synthetic 14-04 refund ${Date.now().toString(36)}`, { subscription: false });
  clinic = owner.tenantId;
  psql(`insert into public.billing_profiles (tenant_id, legal_name, state_code) values ('${clinic}', 'Synthetic Refund Abuse Pvt Ltd', '29')`);
  const sub = await fake.createSubscription({ planId: "plan_FakeStandard", startAt: START_AT, totalCount: 120, customerNotify: false, notes: { tenant_id: clinic, subject: "base" } });
  subscriptionId = sub.id;
  await storeProviderSubscription(clinic, sub.id, await standardPlanPriceId());
  const auth = fake.authenticate(subscriptionId, "upi");
  expect((await postWebhook({ body: auth.body, eventId: auth.eventId, secret: SECRET })).status).toBe(200);
  await runSync(fake, now, WORKER);
  clock = new Date(START_AT * 1000 + 5 * 60_000);
  const charged = fake.charge(subscriptionId, true);
  expect((await postWebhook({ body: charged.body, eventId: charged.eventId, secret: SECRET })).status).toBe(200);
  await runSync(fake, now, WORKER);
  providerPayment = (JSON.parse(charged.body) as { payload: { payment: { entity: { id: string } } } }).payload.payment.entity.id;
  paymentRowId = sql1(`select id from public.saas_payments where provider_payment_id = '${providerPayment}'`) ?? "";
  expect(sql1(`select amount_paise || '|' || status from public.saas_payments where id = '${paymentRowId}'`)).toBe("176882|captured");
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  psql(`delete from ops.jobs where kind = 'billing.refund' and (payload ->> 'refund_id')::uuid in (select id from billing_internal.saas_refunds where tenant_id = '${clinic}')`);
  psql(`delete from private.platform_refund_requests where payment_id = '${paymentRowId}'`);
  psql(`delete from billing_internal.saas_refunds where tenant_id = '${clinic}'`);
  psql(`delete from billing_internal.reconcile_findings where tenant_id = '${clinic}'`);
  for (const id of [adminId, rpcAdminId]) if (id) psql(`delete from public.platform_admins where user_id = '${id}'`);
  cleanupBilling([], [subscriptionId], WORKER);
});

describe("a settled refund's job run again", () => {
  it("makes no second provider refund and no second credit note", async () => {
    const [refundId] = psql(`select billing_internal.refund_request('${paymentRowId}', 10000, 'normal', 'goodwill', 'synthetic', null, 'sql', now()) ->> 'refund_id'`);
    await runJobs({
      db: getAdminClient(),
      budgetMs: 25_000,
      batch: 20,
      leaseSeconds: 120,
      perTenant: 20,
      worker: WORKER,
      source: "test",
      kinds: [BILLING_REFUND_KIND],
      handlers: { [BILLING_REFUND_KIND]: createBillingRefundHandler({ provider: () => fake, now }) as never },
    });
    expect(sql1(`select status from billing_internal.saas_refunds where id = '${refundId}'`)).toBe("processed");
    const atProvider = (await fake.fetchRefunds(providerPayment)).length;
    const notes = creditNotes();
    // The same job delivered twice more (a duplicate claim after a lease loss, an operator replay).
    for (let i = 0; i < 2; i++) {
      const again = await createBillingRefundHandler({ provider: () => fake, now }).run(job(refundId!), { refund_id: refundId! }, ctx());
      expect(again).toEqual({ outcome: "done" });
    }
    expect((await fake.fetchRefunds(providerPayment)).length).toBe(atProvider);
    expect(creditNotes()).toBe(notes);
    expect(sql1(`select refunded_paise from public.saas_payments where id = '${paymentRowId}'`)).toBe("10000");
  }, 60_000);
});

describe("concurrent refunds over the cap", () => {
  it("ten job-path requests of ₹500 at once on the remaining ₹1,668.82: exactly three are accepted", async () => {
    const before = heldPaise();
    const answers = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        psqlAsync(`select billing_internal.refund_request('${paymentRowId}', 50000, 'normal', 'goodwill', 'synthetic', null, 'sql', now()) ->> 'refund_id'`),
      ),
    );
    expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(3);
    for (const a of answers) if (a.status === "rejected") expect(String(a.reason)).toContain("REFUND_EXCEEDS_CAPTURED");
    expect(heldPaise()).toBe(before + 150000);
    expect(heldPaise()).toBeLessThanOrEqual(176882);
  }, 120_000);

  it("ten admin-path requests (distinct request ids, an aal2 admin with a fresh step-up) at once never exceed the captured amount", async () => {
    // An admin without a factor: a password amr from now is the D-11 'sensitive' proof (as platform_coupon_reads.test.sql simulates).
    const u = await createUnlinkedUser();
    rpcAdminId = u.userId;
    psql(`insert into public.platform_admins (user_id) values ('${rpcAdminId}')`);
    // V2-14 D-9 (000201): recent_auth_ok also needs a live session, so the claims name a real auth.sessions row.
    const sessionId = randomUUID();
    psql(`insert into auth.sessions (id, user_id) values ('${sessionId}', '${rpcAdminId}')`);
    const left = 176882 - heldPaise();
    const amount = Math.floor(left / 4) + 1; // three fit, the fourth would exceed
    const claims = () =>
      JSON.stringify({ sub: rpcAdminId, role: "authenticated", aal: "aal2", session_id: sessionId, amr: [{ method: "password", timestamp: Math.floor(Date.now() / 1000) }] });
    const answers = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        psqlAsync(
          `begin; select set_config('request.jwt.claims', '${claims()}', true); set local role authenticated; ` +
            `select public.platform_refund_payment_once('${clinic}', '${paymentRowId}', ${amount}, 'normal', 'goodwill', 'synthetic', '${randomUUID()}') ->> 'replayed'; commit;`,
        ),
      ),
    );
    const accepted = answers.filter((a) => a.status === "fulfilled" && a.value.includes("false")).length;
    expect(accepted).toBe(3);
    expect(heldPaise()).toBeLessThanOrEqual(176882);
  }, 120_000);
});

describe("who may refund", () => {
  it("an aal1 platform admin: the portal action answers forbidden and the RPC is refused with that session; nothing is written", async () => {
    const client = await aal1PlatformAdmin();
    const rows = refundRows();
    state.client = client;
    const result = await refundPaymentAction({
      targetTenantId: clinic,
      paymentId: paymentRowId,
      amountPaise: 100,
      speed: "normal",
      reasonCode: "goodwill",
      reason: "synthetic aal1 attempt",
      totpCode: "000000",
      requestId: randomUUID(),
    });
    expect(result).toMatchObject({ ok: false });
    expect((result as { error?: string }).error ?? JSON.stringify(result)).toMatch(/forbidden/i);
    const direct = await client.rpc("platform_refund_payment_once", {
      p_tenant: clinic,
      p_payment: paymentRowId,
      p_amount_paise: 100,
      p_speed: "normal",
      p_reason_code: "goodwill",
      p_reason: "synthetic aal1 attempt",
      p_request: randomUUID(),
    });
    expect(direct.error?.message).toMatch(/PLATFORM_ADMIN_REQUIRED|RECENT_AUTH_REQUIRED/);
    expect(refundRows()).toBe(rows);
    expect(adminEmail).toContain("@");
  }, 60_000);

  it("the clinic's own owner session and anon cannot reach any refund RPC", async () => {
    const rows = refundRows();
    const args = { p_tenant: clinic, p_payment: paymentRowId, p_amount_paise: 100, p_speed: "normal", p_reason_code: "goodwill", p_reason: "synthetic", p_request: randomUUID() };
    const asOwner = await owner.client.rpc("platform_refund_payment_once", args);
    expect(asOwner.error?.message).toMatch(/PLATFORM_ADMIN_REQUIRED/);
    const ownerSystem = await owner.client.rpc("billing_refund_system" as never, { p_action: "request", p_refund: randomUUID(), p_args: {}, p_now: new Date().toISOString() } as never);
    expect(ownerSystem.error).not.toBeNull();
    const anon = createSupabaseClient(publicEnv.NEXT_PUBLIC_SUPABASE_URL, publicEnv.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
    const asAnon = await anon.rpc("platform_refund_payment_once", args);
    expect(asAnon.error).not.toBeNull();
    // The portal action with the owner's session: forbidden before any RPC.
    state.client = owner.client;
    const viaAction = await refundPaymentAction({
      targetTenantId: clinic,
      paymentId: paymentRowId,
      amountPaise: 100,
      speed: "normal",
      reasonCode: "goodwill",
      reason: "synthetic owner attempt",
      totpCode: "000000",
      requestId: randomUUID(),
    });
    expect(viaAction).toMatchObject({ ok: false });
    expect(refundRows()).toBe(rows);
  }, 60_000);
});
