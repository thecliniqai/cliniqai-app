/**
 * V2-12B 12B-01 L2 contract (AI_STRATEGY §7 L2, §4.1, §4.6; 12B-PLAN 12B-01 tests). The real gateway and the real Vertex adapter against the
 * local stack, with MSW answering at the socket for asia-south1-aiplatform.googleapis.com (tests/setup/worker-guard.ts `mswFetch`: a request
 * MSW did not handle still never leaves 127.0.0.1). The adapter's only seam is a bearer token in place of the service-account exchange.
 *
 * Proves: the outbound body holds no known identifier and no 10-digit run; the host and path are the India region's; malformed output is
 * "could not draft" with the quota released; a reservation that expires mid-call discards the draft and restores the quota; each subscription
 * state of AI §4.6 and every refusal (not entitled, not opted in, objected, killed by env and by platform flag, over quota, rate limited)
 * makes zero provider requests; a mid-call kill discards the draft; a nurse and a receptionist are forbidden. Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { delay, http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { generateScribe } from "@/lib/integrations/ai/gateway";
import { createVertexProvider, VERTEX_HOST } from "@/lib/integrations/ai/vertex";
import type { AiRuntimeConfig } from "@/lib/integrations/ai/config";
import { ctxFor } from "../helpers/context";
import { loopbackPassthrough } from "../helpers/msw";
import { fillBucket } from "../helpers/rate-limit";
import { psql } from "../helpers/sql";
import { getAdminClient } from "../helpers/supabase-admin";
import { seedTenantSubscription } from "../helpers/tenants";
import {
  clearAiBuckets,
  liveReservations,
  scribeFlag,
  scribeUnits,
  seedScribeWorld,
  setScribeFlag,
  SYNTHETIC_GUARDIAN_NAME,
  SYNTHETIC_PATIENT_NAME,
  SYNTHETIC_PATIENT_PHONE,
  type ScribeWorld,
} from "../helpers/ai";
import { mswFetch } from "../setup/worker-guard";

const PROJECT = "synthetic-l2-project";
const MODEL = "gemini-3.5-flash-lite";
const CONFIG: AiRuntimeConfig = { provider: "vertex", project: PROJECT, location: "asia-south1", modelId: MODEL };
const ENDPOINT = `https://${VERTEX_HOST}/v1beta1/projects/${PROJECT}/locations/asia-south1/publishers/google/models/${MODEL}:generateContent`;

interface Captured {
  url: URL;
  authorization: string | null;
  apiKey: string | null;
  body: string;
}
let captured: Captured[] = [];

const server = setupServer(loopbackPassthrough);
let net: { restore: () => void };

/** A Vertex generateContent answer whose text is `json` (the model's structured output). */
function vertexAnswer(json: unknown) {
  return HttpResponse.json({
    candidates: [{ content: { role: "model", parts: [{ text: typeof json === "string" ? json : JSON.stringify(json) }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 420, candidatesTokenCount: 96, totalTokenCount: 516 },
  });
}

type Answer = (body: string) => Response | Promise<Response>;
function answerWith(answer: Answer) {
  server.use(
    http.post(ENDPOINT, async ({ request }) => {
      const body = await request.text();
      captured.push({ url: new URL(request.url), authorization: request.headers.get("authorization"), apiKey: request.headers.get("x-goog-api-key"), body });
      return answer(body);
    }),
  );
}

const SHORTHAND = `Ramesh c/o fvr x3d, cough 2d. mob ${SYNTHETIC_PATIENT_PHONE.slice(3)}. mother Sunita says no vomiting. o/e throat congested. adv steam inhalation BD, tab PCM 500 SOS`;
const GOOD = {
  complaints: [
    { text: "Fever for 3 days", source_span: "fvr x3d" },
    { text: "Cough for 2 days", source_span: "cough 2d" },
  ],
  examination: [{ text: "Throat congested", source_span: "throat congested" }],
  advice: [
    { text: "Steam inhalation twice daily", source_span: "steam inhalation BD" },
    { text: "Tablet paracetamol 500 mg if needed", source_span: "tab PCM 500 SOS" },
  ],
  diagnosis_as_written: [],
};

let world: ScribeWorld;
let flagBefore = false;
const provider = () => createVertexProvider(CONFIG, { bearer: async () => "synthetic-test-token" });

beforeAll(async () => {
  net = mswFetch([VERTEX_HOST]);
  flagBefore = scribeFlag();
  server.listen({ onUnhandledFrame: "error" });
  world = await seedScribeWorld("L2");
}, 120_000);
beforeEach(() => {
  captured = [];
  clearAiBuckets(world.doctor.userId, world.owner.tenantId);
  if (!scribeFlag()) setScribeFlag(true);
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  setScribeFlag(flagBefore);
  server.close();
  net.restore();
});

const draftAs = (who: ScribeWorld["doctor"], visitId: string, shorthand = SHORTHAND, timeoutMs?: number) =>
  generateScribe(ctxFor(who), { visitId, shorthand }, { provider: provider(), timeoutMs });

describe("the outbound request (PHI never reaches the provider body)", () => {
  it("is pseudonymised, India-region and authenticated; the draft comes back re-identified with one ai_calls row and one unit", async () => {
    answerWith(() => vertexAnswer(GOOD));
    const visit = await world.newVisit();
    const before = scribeUnits(world.owner.tenantId);

    const result = await draftAs(world.doctor, visit);

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(captured).toHaveLength(1);
    const req = captured[0];
    expect(req.url.hostname).toBe("asia-south1-aiplatform.googleapis.com");
    expect(req.url.pathname).toContain("/locations/asia-south1/");
    expect(req.authorization).toBe("Bearer synthetic-test-token");
    expect(req.apiKey).toBeNull();
    const body = req.body.toLowerCase();
    for (const token of [...SYNTHETIC_PATIENT_NAME.split(" "), ...SYNTHETIC_GUARDIAN_NAME.split(" "), "qzxdoc", "priti"]) {
      expect(body, `"${token}" reached the provider`).not.toContain(token.toLowerCase());
    }
    expect(body).not.toContain(SYNTHETIC_PATIENT_PHONE.slice(3));
    expect(body).not.toContain("1984");
    expect(/\d(?:[\s.-]?\d){9,}/.test(req.body), "a 10-digit run reached the provider").toBe(false);
    // The allow-listed context is there (age, sex, vitals), and the structured-output schema is the provider-native one.
    expect(body).toContain("sex: male");
    expect(body).toContain("systolic 130");
    expect(body).toContain('"responsemimetype":"application/json"');
    expect(body).toContain("responsejsonschema");

    if (!result.ok) return;
    expect(result.draft.complaints.map((c) => c.text)).toEqual(["Fever for 3 days", "Cough for 2 days"]);
    expect(result.draft.advice.find((a) => a.text.includes("paracetamol"))?.moveToRx).toBe(true);
    const { data: rows } = await getAdminClient().from("ai_calls").select("*").eq("id", result.draft.callId);
    expect(rows).toHaveLength(1);
    expect(rows![0]).toMatchObject({ status: "ok", visit_id: visit, user_id: world.doctor.userId, provider: "vertex", region: "asia-south1", model: MODEL, input_tokens: 420, output_tokens: 96, accepted: "none" });
    expect(scribeUnits(world.owner.tenantId)).toBe(before + 1);
    expect(liveReservations(world.owner.tenantId)).toBe(0);
  });

  it("12B-05a (review 1): an item grounded only in the context line (not the doctor's notes) is dropped", async () => {
    answerWith(() =>
      vertexAnswer({ ...GOOD, complaints: [...GOOD.complaints, { text: "Known hypertension", source_span: "known conditions: Hypertension" }] }),
    );
    const visit = await world.newVisit();
    const result = await draftAs(world.doctor, visit);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(captured[0].body).toContain("known conditions: Hypertension");
    expect(result.draft.complaints.map((c) => c.text)).toEqual(["Fever for 3 days", "Cough for 2 days"]);
    expect(result.draft.fabricationDrops).toBe(1);
  });

  it("a shorthand that still carries a 10-digit run after replacement is blocked before the provider (pii_blocked row, quota released)", async () => {
    answerWith(() => vertexAnswer(GOOD));
    const visit = await world.newVisit();
    const before = scribeUnits(world.owner.tenantId);
    const result = await draftAs(world.doctor, visit, "c/o fever, ref no 12345678901 from lab");
    expect(result).toEqual({ ok: false, code: "pii_blocked" });
    expect(captured).toHaveLength(0);
    expect(scribeUnits(world.owner.tenantId)).toBe(before);
    expect(liveReservations(world.owner.tenantId)).toBe(0);
    const { data } = await getAdminClient().from("ai_calls").select("status, pii_blocked").eq("visit_id", visit);
    expect(data).toEqual([{ status: "pii_blocked", pii_blocked: true }]);
  });
});

describe("provider failures never produce a draft and release the quota", () => {
  it.each([
    ["malformed model output", () => vertexAnswer("not json at all {"), "could_not_draft", "invalid_output"],
    ["output outside the schema", () => vertexAnswer({ complaints: "fever" }), "could_not_draft", "invalid_output"],
    ["a 503 from Vertex", () => new HttpResponse("unavailable", { status: 503 }), "unavailable", "provider_error"],
  ] as const)("%s", async (_label, answer, code, status) => {
    answerWith(answer);
    const visit = await world.newVisit();
    const before = scribeUnits(world.owner.tenantId);
    const result = await draftAs(world.doctor, visit);
    expect(result).toEqual({ ok: false, code });
    expect(captured).toHaveLength(1);
    expect(scribeUnits(world.owner.tenantId)).toBe(before);
    expect(liveReservations(world.owner.tenantId)).toBe(0);
    const { data } = await getAdminClient().from("ai_calls").select("status").eq("visit_id", visit);
    expect(data).toEqual([{ status }]);
  });

  it("a hung provider is aborted at the timeout (timeout row, quota released)", async () => {
    answerWith(async () => {
      await delay("infinite");
      return vertexAnswer(GOOD);
    });
    const visit = await world.newVisit();
    const before = scribeUnits(world.owner.tenantId);
    const started = Date.now();
    const result = await draftAs(world.doctor, visit, SHORTHAND, 300);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toEqual({ ok: false, code: "unavailable" });
    expect(scribeUnits(world.owner.tenantId)).toBe(before);
    expect(liveReservations(world.owner.tenantId)).toBe(0);
    const { data } = await getAdminClient().from("ai_calls").select("status").eq("visit_id", visit);
    expect(data).toEqual([{ status: "timeout" }]);
  });

  it("a reservation that expires mid-call discards the draft (05b hand-off) and the quota is not used", async () => {
    answerWith(() => {
      psql(`update public.ai_quota_reservations set expires_at = now() - interval '1 second', created_at = now() - interval '2 minutes' where tenant_id = '${world.owner.tenantId}'`);
      return vertexAnswer(GOOD);
    });
    const visit = await world.newVisit();
    const before = scribeUnits(world.owner.tenantId);
    const result = await draftAs(world.doctor, visit);
    expect(result).toEqual({ ok: false, code: "unavailable" });
    expect(scribeUnits(world.owner.tenantId)).toBe(before);
    expect(liveReservations(world.owner.tenantId)).toBe(0);
    const { data } = await getAdminClient().from("ai_calls").select("status").eq("visit_id", visit);
    expect(data).toEqual([{ status: "expired" }]);
  });

  it("a mid-call kill (platform flag) discards the draft and releases the reservation", async () => {
    answerWith(() => {
      setScribeFlag(false);
      return vertexAnswer(GOOD);
    });
    const visit = await world.newVisit();
    const before = scribeUnits(world.owner.tenantId);
    try {
      const result = await draftAs(world.doctor, visit);
      expect(result).toEqual({ ok: false, code: "killed" });
    } finally {
      setScribeFlag(true);
    }
    expect(captured).toHaveLength(1);
    expect(scribeUnits(world.owner.tenantId)).toBe(before);
    expect(liveReservations(world.owner.tenantId)).toBe(0);
    const { data } = await getAdminClient().from("ai_calls").select("status").eq("visit_id", visit);
    expect(data).toEqual([{ status: "discarded" }]);
  });
});

describe("every refusal makes zero provider requests", () => {
  beforeEach(() => answerWith(() => vertexAnswer(GOOD)));

  it("killed by the deploy switch (no provider configured)", async () => {
    const visit = await world.newVisit();
    expect(await generateScribe(ctxFor(world.doctor), { visitId: visit, shorthand: SHORTHAND }, { provider: null })).toEqual({ ok: false, code: "killed" });
    expect(captured).toHaveLength(0);
  });

  it("killed by the platform flag", async () => {
    const visit = await world.newVisit();
    setScribeFlag(false);
    try {
      expect(await draftAs(world.doctor, visit)).toEqual({ ok: false, code: "killed" });
    } finally {
      setScribeFlag(true);
    }
    expect(captured).toHaveLength(0);
  });

  it("not opted in", async () => {
    const visit = await world.newVisit();
    await world.owner.client.rpc("set_ai_opt_in", { p_tenant: world.owner.tenantId, p_enabled: false, p_terms_version: "ai-terms-v1" });
    try {
      expect(await draftAs(world.doctor, visit)).toEqual({ ok: false, code: "not_opted_in" });
    } finally {
      await world.owner.client.rpc("set_ai_opt_in", { p_tenant: world.owner.tenantId, p_enabled: true, p_terms_version: "ai-terms-v1" });
    }
    expect(captured).toHaveLength(0);
  });

  it("the patient objected", async () => {
    const visit = await world.newVisit();
    await getAdminClient().from("patients").update({ ai_processing_objected: true }).eq("id", world.patientId);
    try {
      expect(await draftAs(world.doctor, visit)).toEqual({ ok: false, code: "patient_objected" });
    } finally {
      psql(`update public.patients set ai_processing_objected = false where id = '${world.patientId}'`);
    }
    expect(captured).toHaveLength(0);
  });

  it("over quota", async () => {
    const visit = await world.newVisit();
    const period = psql(`select private.ai_period('${world.owner.tenantId}', now())`)[0];
    psql(`insert into public.ai_usage_monthly (tenant_id, period, feature, units) values ('${world.owner.tenantId}', '${period}', 'ai.scribe', 1500)
          on conflict (tenant_id, period, feature) do update set units = 1500`);
    try {
      expect(await draftAs(world.doctor, visit)).toEqual({ ok: false, code: "over_quota" });
    } finally {
      psql(`update public.ai_usage_monthly set units = 0 where tenant_id = '${world.owner.tenantId}' and feature = 'ai.scribe'`);
    }
    expect(captured).toHaveLength(0);
  });

  it("an expired reservation stops counting: at limit - 1 with a dead reservation the next draft is allowed", async () => {
    const visit = await world.newVisit();
    const period = psql(`select private.ai_period('${world.owner.tenantId}', now())`)[0];
    psql(`insert into public.ai_usage_monthly (tenant_id, period, feature, units) values ('${world.owner.tenantId}', '${period}', 'ai.scribe', 1499)
          on conflict (tenant_id, period, feature) do update set units = 1499`);
    psql(`insert into public.ai_quota_reservations (tenant_id, feature, period, created_at, expires_at, created_by, visit_id)
          values ('${world.owner.tenantId}', 'ai.scribe', '${period}', now() - interval '5 minutes', now() - interval '1 second', '${world.doctor.userId}', '${visit}')`);
    try {
      const result = await draftAs(world.doctor, visit);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(scribeUnits(world.owner.tenantId)).toBe(1500);
    } finally {
      psql(`update public.ai_usage_monthly set units = 0 where tenant_id = '${world.owner.tenantId}' and feature = 'ai.scribe'`);
      psql(`delete from public.ai_quota_reservations where tenant_id = '${world.owner.tenantId}'`);
    }
  });

  it.each(["ai.user", "ai.tenant"] as const)("rate limited (%s)", async (policy) => {
    const visit = await world.newVisit();
    fillBucket(policy, policy === "ai.user" ? world.doctor.userId : world.owner.tenantId);
    try {
      expect(await draftAs(world.doctor, visit)).toEqual({ ok: false, code: "rate_limited" });
    } finally {
      clearAiBuckets(world.doctor.userId, world.owner.tenantId);
    }
    expect(captured).toHaveLength(0);
    expect(liveReservations(world.owner.tenantId)).toBe(0);
  });

  it.each(["nurse", "receptionist"] as const)("a %s is forbidden", async (role) => {
    const visit = await world.newVisit();
    expect(await draftAs(world[role], visit)).toEqual({ ok: false, code: "forbidden" });
    expect(captured).toHaveLength(0);
  });

  it("a signed visit (Rule H4) is refused", async () => {
    const visit = await world.newVisit("completed");
    expect(await draftAs(world.doctor, visit)).toEqual({ ok: false, code: "record_signed" });
    expect(captured).toHaveLength(0);
  });
});

describe("one row per subscription state (AI §4.6)", () => {
  afterAll(async () => {
    await seedTenantSubscription(world.owner.tenantId, { status: "trialing" });
    await getAdminClient().from("tenant_entitlement_overrides").delete().eq("tenant_id", world.owner.tenantId);
  });

  const STATES: Array<[string, () => Promise<void>, "ok" | string]> = [
    ["incomplete", async () => void (await seedTenantSubscription(world.owner.tenantId, { status: "incomplete" })), "locked"],
    ["trialing", async () => void (await seedTenantSubscription(world.owner.tenantId, { status: "trialing" })), "ok"],
    ["active on standard (PO-25 default)", async () => void (await seedTenantSubscription(world.owner.tenantId, { status: "active" })), "not_entitled"],
    [
      "comped by override",
      async () => {
        await seedTenantSubscription(world.owner.tenantId, { status: "active" });
        const expires = new Date(Date.now() + 30 * 86_400_000).toISOString();
        await getAdminClient().from("tenant_entitlement_overrides").insert([
          { tenant_id: world.owner.tenantId, key: "ai.scribe", enabled: true, expires_at: expires, reason: "Synthetic UAT comp" },
          { tenant_id: world.owner.tenantId, key: "ai.scribe.monthly_drafts", enabled: true, limit_value: 1500, expires_at: expires, reason: "Synthetic UAT comp" },
        ]);
      },
      "ok",
    ],
    [
      "expired",
      async () => {
        await getAdminClient().from("tenant_entitlement_overrides").delete().eq("tenant_id", world.owner.tenantId);
        await seedTenantSubscription(world.owner.tenantId, { status: "expired" });
      },
      "locked",
    ],
    [
      "archived",
      async () => {
        await seedTenantSubscription(world.owner.tenantId, { status: "expired" });
        psql(`update public.tenant_subscriptions set status = 'archived' where tenant_id = '${world.owner.tenantId}'`);
      },
      "locked",
    ],
  ];

  it.each(STATES)("%s", async (_state, seed, expected) => {
    answerWith(() => vertexAnswer(GOOD));
    const visit = await world.newVisit();
    await seed();
    const result = await draftAs(world.doctor, visit);
    if (expected === "ok") {
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(captured).toHaveLength(1);
    } else {
      expect(result).toEqual({ ok: false, code: expected });
      expect(captured).toHaveLength(0);
    }
  });
});
