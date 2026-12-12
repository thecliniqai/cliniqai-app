// Semgrep fixture (V2-14 14-02).
export async function POST(request: NextRequest) {
  const body = await request.json();
  // ruleid: billing-state-from-request
  await db.rpc("apply_provider_state", { p_state: body.state });
  const event = await verifiedProviderEvent(request.headers);
  // ok: billing-state-from-request
  await db.rpc("apply_provider_state", { p_state: event.state });
}

export async function changePlan(form: FormData) {
  const plan = form.get("plan");
  // ruleid: billing-state-from-request
  await db.rpc("set_subscription_plan", { p_plan: plan });
  // ok: billing-state-from-request
  await db.rpc("get_subscription_summary", { p_plan: plan });
}

// V2-14 F-6 (L3): a request-chosen function, a variable function name, and direct subscription-state writes.
export async function PUT(request: NextRequest) {
  const body = await request.json();
  // ruleid: billing-state-from-request
  await db.rpc(body.fn, {});
  const command = pickCommand();
  // ruleid: billing-state-from-request
  await db.rpc(command, { p_plan: body.plan });
  // ok: billing-state-from-request
  await db.rpc(command, { p_plan: "basic" });
  // ruleid: billing-state-from-request
  await db.from("subscriptions").update({ status: body.status }).eq("tenant_id", tenantId);
  // ruleid: billing-state-from-request
  await db.schema("billing_internal").from("coupon_redemptions").insert({ code: body.code });
  // ok: billing-state-from-request
  await db.from("billing_profiles").upsert({ legal_name: body.legalName });
  const event = await verifiedProviderEvent(request.headers);
  // ok: billing-state-from-request
  await db.from("subscriptions").update({ status: event.status }).eq("tenant_id", tenantId);
}
