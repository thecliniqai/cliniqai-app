/**
 * V2-12A 12A-05 (D-16, P2-09; threat "webhook secret disclosure"): a webhook's signing secret is shown once (create,
 * rotate) and never again.
 *   - type: the list item has no secret field (compile-time), and the runtime list carries no secret value;
 *   - the database: `authenticated` cannot select signing_secret (column grant revoked, migration 000163);
 *   - rotation: a new secret once, the list shows its last4 only, the old secret stays valid 24 h and the delivery claim
 *     returns it for the dual signature header; both signatures verify.
 * Synthetic data only; no outbound request (the subscription row is written directly: the SSRF check of the create path
 * resolves DNS).
 */
import { beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { listWebhookSubscriptions, rotateWebhookSecret } from "@/features/webhooks/service";
import type { WebhookSubscriptionItem } from "@/features/webhooks/constants";
import type { ServiceContext } from "@/lib/auth/context";
import { generateWebhookSignature, verifyWebhookSignature } from "@/lib/webhooks/signer";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { getAdminClient } from "../helpers/supabase-admin";

const OLD_SECRET = `whsec_${"c0ffee".repeat(8)}`;
let owner: SeededTenant;
let subscriptionId: string;

function ctx(): ServiceContext {
  return { userId: owner.userId, tenantId: owner.tenantId, roles: ["owner"], actorType: "user", db: owner.client };
}

beforeAll(async () => {
  owner = await seedTenantWithOwner("Webhook Secret Masking");
  const { data, error } = await getAdminClient()
    .from("webhook_subscriptions")
    .insert({
      tenant_id: owner.tenantId,
      endpoint_url: "https://hooks.example.test/clinic",
      event_types: ["appointment.cancelled"],
      signing_secret: OLD_SECRET,
      created_by: owner.userId,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error("subscription seed failed");
  subscriptionId = data.id;
}, 60_000);

describe("webhook secrets are shown once", () => {
  it("the list item type has no secret field", () => {
    expectTypeOf<WebhookSubscriptionItem>().not.toHaveProperty("signingSecret");
    expectTypeOf<WebhookSubscriptionItem>().toHaveProperty("secretLast4").toEqualTypeOf<string>();
  });

  it("the list answers last4 only: no secret value anywhere in it", async () => {
    const res = await listWebhookSubscriptions(ctx());
    expect(res.success).toBe(true);
    expect(res.subscriptions).toHaveLength(1);
    expect(res.subscriptions[0]).toMatchObject({ id: subscriptionId, secretLast4: OLD_SECRET.slice(-4), previousSecretValidUntil: null });
    expect(JSON.stringify(res)).not.toContain(OLD_SECRET);
    expect(JSON.stringify(res)).not.toMatch(/whsec_[0-9a-f]{8,}/);
  });

  it("a member cannot select signing_secret (column grant revoked)", async () => {
    const { data, error } = await owner.client.from("webhook_subscriptions").select("id, signing_secret").eq("id", subscriptionId);
    expect(data).toBeNull();
    expect(error?.code).toBe("42501");
  });

  it("rotation returns a new secret once; the list shows its last4; the old one stays valid 24 h", async () => {
    const rotated = await rotateWebhookSecret(ctx(), subscriptionId);
    expect(rotated.success).toBe(true);
    expect(rotated.signingSecret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const secret = rotated.signingSecret!;
    expect(Date.parse(rotated.previousValidUntil!) - Date.now()).toBeGreaterThan(23 * 3600_000);

    const list = await listWebhookSubscriptions(ctx());
    expect(list.subscriptions[0].secretLast4).toBe(secret.slice(-4));
    expect(list.subscriptions[0].previousSecretValidUntil).not.toBeNull();
    expect(JSON.stringify(list)).not.toContain(secret);
    expect(JSON.stringify(list)).not.toContain(OLD_SECRET);

    // The delivery claim (service role, the job runner) returns both secrets while the old one is valid.
    const admin = getAdminClient();
    const { data: delivery, error } = await admin
      .from("webhook_delivery_queue")
      .insert({ tenant_id: owner.tenantId, subscription_id: subscriptionId, event_type: "appointment.cancelled", payload: "{}", status: "pending" })
      .select("id")
      .single();
    if (error || !delivery) throw new Error("delivery seed failed");
    const { data: claimed } = await admin.rpc("webhook_delivery_claim", { p_id: delivery.id });
    const row = (claimed as { signing_secret: string; previous_signing_secret: string | null }[])[0];
    expect(row.signing_secret).toBe(secret);
    expect(row.previous_signing_secret).toBe(OLD_SECRET);

    // The dual signature header verifies with either secret, and with no other.
    const { header } = generateWebhookSignature('{"event":"x"}', secret, undefined, OLD_SECRET);
    expect(header.match(/v1=/g)).toHaveLength(2);
    expect(verifyWebhookSignature('{"event":"x"}', header, secret).valid).toBe(true);
    expect(verifyWebhookSignature('{"event":"x"}', header, OLD_SECRET).valid).toBe(true);
    expect(verifyWebhookSignature('{"event":"x"}', header, `whsec_${"0".repeat(48)}`).valid).toBe(false);
  });
});
