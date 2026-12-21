/**
 * Helpers for the V2-13b billing specs (13B-01): a locally generated webhook secret, signed calls to the Razorpay webhook route
 * handler, an `incomplete` clinic with a stored provider subscription, the sync job run through the real runner, and cleanup.
 * Synthetic data only; secrets are random per run (no key-shaped literal in the repository).
 */
import { randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/webhooks/razorpay/route";
import { signRazorpayWebhook } from "@/lib/billing/webhook";
import type { BillingProvider } from "@/lib/billing/provider";
import { runJobs } from "@/lib/jobs/internal/runner";
import { BILLING_SYNC_KIND, createBillingSyncHandler } from "@/lib/jobs/internal/handlers/billing-sync";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql } from "../helpers/sql";

export const WEBHOOK_URL = "http://127.0.0.1:3100/api/webhooks/razorpay";

/** A fresh webhook secret per run, built at run time. */
export function testWebhookSecret(): string {
  return ["test", "whsec", randomBytes(16).toString("hex")].join("_");
}

export function specEventId(): string {
  return `evtSpec${randomBytes(9).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 12)}`;
}

export interface WebhookCall {
  body: string | Buffer;
  eventId?: string | null;
  secret?: string;
  signature?: string | null;
  headers?: Record<string, string>;
}

/** Calls the route handler with a Razorpay-shaped request; the signature is computed over `body` with `secret` unless given. */
export async function postWebhook(call: WebhookCall): Promise<{ status: number; body: unknown; ms: number }> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(call.headers ?? {}) };
  if (call.eventId !== null) headers["x-razorpay-event-id"] = call.eventId ?? specEventId();
  const signature = call.signature !== undefined ? call.signature : call.secret ? signRazorpayWebhook(call.body, call.secret) : null;
  if (signature !== null) headers["x-razorpay-signature"] = signature;
  const body = typeof call.body === "string" ? call.body : new Uint8Array(call.body);
  const request = new NextRequest(WEBHOOK_URL, { method: "POST", headers, body });
  const started = performance.now();
  const response = await POST(request);
  const ms = performance.now() - started;
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as unknown) : null, ms };
}

/** A clinic left `incomplete` (no trial yet), as `create_clinic_with_owner` leaves it; returns its id. */
export async function seedIncompleteClinic(name: string): Promise<string> {
  const admin = getAdminClient();
  const { data, error } = await admin.from("tenants").insert({ name }).select("id").single();
  if (error || !data) throw new Error(`seed clinic failed: ${error?.code}`);
  return data.id;
}

/** Stores the provider subscription on the clinic (what 13B-02's Start trial does before checkout opens). */
export async function storeProviderSubscription(tenantId: string, subscriptionId: string, planPriceId: string | null): Promise<void> {
  const admin = getAdminClient();
  const { error } = await admin
    .from("tenant_subscriptions")
    .update({ provider_subscription_id: subscriptionId, plan_price_id: planPriceId })
    .eq("tenant_id", tenantId);
  if (error) throw new Error(`store subscription failed: ${error.code}`);
}

/** One runner pass over the sync job kind with `provider` and the billing clock `now`. */
export async function runSync(provider: BillingProvider, now: () => Date, worker: string) {
  return runJobs({
    db: getAdminClient(),
    budgetMs: 25_000,
    batch: 20,
    leaseSeconds: 120,
    perTenant: 20,
    worker,
    source: "test",
    kinds: [BILLING_SYNC_KIND],
    handlers: { [BILLING_SYNC_KIND]: createBillingSyncHandler({ provider: () => provider, now }) as never },
  });
}

const SAFE = /^[A-Za-z0-9_.:-]+$/;
const q = (value: string) => {
  if (!SAFE.test(value)) throw new Error("unsafe literal");
  return `'${value}'`;
};

export function sql1(query: string): string | null {
  return psql(query)[0] ?? null;
}

export function webhookEventRow(eventId: string): string | null {
  return sql1(
    `select row(event_type, provider_subscription_id, processed_at is not null, attempts, coalesce(last_error, '-'))::text ` +
      `from billing_internal.provider_webhook_events where event_id = ${q(eventId)}`,
  );
}

export function syncJobs(subscriptionId: string): string[] {
  return psql(`select status from ops.jobs where kind = 'billing.sync_subscription' and dedupe_key like ${q(`billing.sync:${subscriptionId}`)} || ':%' order by created_at`);
}

/** Removes a spec's clinics, events, jobs and runner rows. */
export function cleanupBilling(tenantIds: string[], subscriptionIds: string[], worker: string): void {
  for (const id of subscriptionIds) {
    psql(`delete from ops.jobs where dedupe_key like ${q(`billing.sync:${id}`)} || ':%'`);
    psql(`delete from billing_internal.provider_webhook_events where provider_subscription_id = ${q(id)}`);
  }
  psql("delete from billing_internal.provider_webhook_events where event_id like 'evtSpec%'");
  psql(`delete from ops.job_runner_runs where worker like ${q(worker)} || '%'`);
  for (const id of tenantIds) {
    if (!/^[0-9a-f-]{36}$/.test(id)) continue;
    psql(`delete from billing_internal.saas_refunds where tenant_id = '${id}'; delete from public.saas_invoices where tenant_id = '${id}'; delete from public.saas_payments where tenant_id = '${id}'; delete from public.tenants where id = '${id}'`);
  }
}
