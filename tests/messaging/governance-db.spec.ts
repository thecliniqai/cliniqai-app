/**
 * V2-12A 12A-03 (P1-13, D-3; migration 000161): the governance rule at enqueue and at send, through the real request RPC, the real
 * `message.send` handler and the job runner on the local stack.
 *
 * - Tracer: an Rx-link send (`prescription_ready`, `public.enqueue_message` as the clinic's owner) for an opted-out patient is refused
 *   at enqueue with `OPTED_OUT` and writes no queue row; the same patient's row queued BEFORE the opt-out is cancelled when the sender
 *   claims it (`governance:OPTED_OUT`), the provider is never called and the job finishes.
 * - MSW contract (`tests/messaging/msg91-contract.spec.ts` pattern, `onUnhandledFrame: "error"`): with the real `Msg91Provider`, a row
 *   blocked at send puts no request body on the wire; the same setup does send a body for an allowed row (positive control).
 *
 * Fails-without (High: message to an opted-out patient), recorded in 12A-NOTES.md: with the claim-time re-check removed from
 * public.communication_queue_claim, the pre-opt-out row is handed to the provider (the tracer's "never called" fails).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { postMsg91, seedConversation, senderOf, useWebhookSecret } from "./inbound-helpers";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { Msg91Provider } from "@/lib/messaging";
import { getAdminClient } from "../helpers/supabase-admin";
import { isLoopbackRequest, loopbackPassthrough } from "../helpers/msw";
import { seedTenantWithOwner, type SeededTenant } from "../helpers/tenants";
import { psql } from "../helpers/sql";
import { mswFetch } from "../setup/worker-guard";
import { letters } from "../jobs/helpers";
import { deleteRunnerRuns, jobsFor, onlyFor, queueState, recordingProvider, runMessages, seedPatient } from "../jobs/message-helpers";

const WORKER = `spec-governance-${letters(8)}`;
let owner: SeededTenant;

beforeAll(async () => {
  owner = await seedTenantWithOwner(`Governance Spec ${letters(6)}`);
});

afterAll(() => {
  deleteRunnerRuns(WORKER);
});

async function sendRxLink(patientId: string): Promise<{ id: string | null; status: string; reason?: string }> {
  const { data, error } = await owner.client.rpc("enqueue_message", {
    p_tenant_id: owner.tenantId,
    p_patient_id: patientId,
    p_visit_id: null as unknown as string,
    p_channel: "whatsapp",
    p_message_type: "prescription_ready",
    p_template_id: "prescription_ready",
    // 12A-06a M-5: a link must be a share link the caller minted for this patient; governance is what this spec is about, so none.
    p_template_params: { patient_name: "Synthetic" },
    p_recipient_phone: null as unknown as string,
    p_recipient_user_id: null as unknown as string,
    p_metadata: {},
  });
  if (error) throw new Error(`enqueue failed: ${error.code}`);
  return data as { id: string | null; status: string; reason?: string };
}

function paramOf(queueId: string, name: string): string {
  if (!/^[0-9a-f-]{36}$/.test(queueId) || !/^[a-z_]+$/.test(name)) throw new Error("paramOf: bad input");
  return psql(`select template_params ->> '${name}' from public.communication_queue where id = '${queueId}'`)[0];
}

function rowsFor(patientId: string): number {
  return Number(psql(`select count(*) from public.communication_queue where patient_id = '${patientId}'`)[0]);
}

async function optOut(patientId: string): Promise<void> {
  const { error } = await getAdminClient().from("patients").update({ whatsapp_opt_out: true }).eq("id", patientId);
  if (error) throw new Error(`opt-out failed: ${error.code}`);
}

describe("message governance at enqueue and at send (12A-03)", () => {
  it("tracer: refused at enqueue with OPTED_OUT (no row); the row queued before the opt-out is cancelled at claim, never sent", async () => {
    const patient = await seedPatient(owner.tenantId, owner.userId);
    const before = await sendRxLink(patient.patientId);
    expect(before).toMatchObject({ status: "pending" });
    const queuedBefore = before.id as string;
    // The synthetic range has 100 numbers, so a parallel spec's due row may go to this same number: the provider under test
    // only sees calls carrying this row's own patient_name (enqueue fills it from the seeded patient's unique full name).
    const mine = { patient_name: paramOf(queuedBefore, "patient_name") };
    expect(mine.patient_name).toMatch(/^Synthetic Patient [a-z]{6}$/);

    await optOut(patient.patientId);
    expect(await sendRxLink(patient.patientId)).toEqual({ id: null, status: "blocked", reason: "OPTED_OUT", deduped: false });
    expect(rowsFor(patient.patientId)).toBe(1);

    const provider = recordingProvider();
    await runMessages(onlyFor(patient.phone, provider, mine), `${WORKER}-tracer`);

    expect(provider.calls).toHaveLength(0);
    expect(queueState(queuedBefore)).toMatchObject({ status: "cancelled", error: "governance:OPTED_OUT" });
    expect(jobsFor(queuedBefore)).toEqual([expect.objectContaining({ status: "done" })]);
  });

  it("inbound STOP (routed by replyMsgId, from the number it was sent to) -> opted out + a withdrawn patient_reply record; a pending reminder of that patient is cancelled at claim", async () => {
    useWebhookSecret();
    try {
      const c = await seedConversation("stop", owner);
      const mine = { patient_name: `Synthetic ${letters(10)}` };
      const { data: pending } = await getAdminClient()
        .from("communication_queue")
        .insert({
          tenant_id: c.tenantId,
          patient_id: c.patientId,
          channel: "whatsapp",
          message_type: "appointment_booked",
          template_id: "appointment_booked",
          template_params: mine,
          recipient_phone: c.phone,
          status: "pending",
          next_retry_at: new Date(Date.now() - 1000).toISOString(),
        })
        .select("id")
        .single();
      // A STOP from another number changes nothing (AR-L1).
      expect((await postMsg91({ uuid: randomUUID(), direction: "0", customerNumber: "919812399999", replyMsgId: c.replyMsgId, text: "STOP" })).status).toBe(200);
      expect(psql(`select whatsapp_opt_out from public.patients where id = '${c.patientId}'`)).toEqual(["f"]);

      expect((await postMsg91({ uuid: randomUUID(), direction: "0", customerNumber: senderOf(c.phone), replyMsgId: c.replyMsgId, text: "Stop reminders" })).status).toBe(200);
      expect(psql(`select whatsapp_opt_out from public.patients where id = '${c.patientId}'`)).toEqual(["t"]);
      expect(
        psql(
          `select status || '|' || evidence || '|' || coalesce(recorded_by::text, 'null') from public.consent_records ` +
            `where patient_id = '${c.patientId}' and consent_type = 'appointment_communications'`
        )
      ).toEqual(["withdrawn|patient_reply|null"]);

      const provider = recordingProvider();
      await runMessages(onlyFor(c.phone, provider, mine), `${WORKER}-stop`);
      expect(provider.calls).toHaveLength(0);
      expect(queueState((pending as { id: string }).id)).toMatchObject({ status: "cancelled", error: "governance:OPTED_OUT" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("12A-06a M-7: a plain STOP (no replyMsgId) opts out by the sender's number: every patient messaged there, with a withdrawn patient_reply record", async () => {
    useWebhookSecret();
    try {
      const c = await seedConversation("plainstop", owner);
      // A STOP without the country code is refused (never read as another number); nothing changes.
      expect((await postMsg91({ uuid: randomUUID(), direction: "0", customerNumber: c.phone.slice(-10), text: "STOP" })).status).toBe(200);
      expect(psql(`select whatsapp_opt_out from public.patients where id = '${c.patientId}'`)).toEqual(["f"]);

      expect((await postMsg91({ uuid: randomUUID(), direction: "0", customerNumber: senderOf(c.phone), text: "STOP" })).status).toBe(200);
      expect(psql(`select whatsapp_opt_out from public.patients where id = '${c.patientId}'`)).toEqual(["t"]);
      expect(
        psql(
          `select status || '|' || evidence || '|' || coalesce(recorded_by::text, 'null') from public.consent_records ` +
            `where patient_id = '${c.patientId}' and consent_type = 'appointment_communications'`
        )
      ).toEqual(["withdrawn|patient_reply|null"]);
      // No reply is queued to a patient who just opted out.
      expect(psql(`select count(*) from public.communication_queue where patient_id = '${c.patientId}' and status = 'pending'`)).toEqual(["0"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("MSW contract: MSG91 receives no body for a blocked row, and does for an allowed one", async () => {
    // Fake numbers outside the synthetic range so the real provider would build a request; only MSW ever sees them.
    const blocked = await seedPatient(owner.tenantId, owner.userId);
    const allowed = await seedPatient(owner.tenantId, owner.userId);
    const blockedPhone = `+9198123${String(Date.now()).slice(-5)}`;
    const allowedPhone = `+9198124${String(Date.now()).slice(-5)}`;
    const admin = getAdminClient();
    await admin.from("patients").update({ phone: blockedPhone }).eq("id", blocked.patientId);
    await admin.from("patients").update({ phone: allowedPhone }).eq("id", allowed.patientId);

    const blockedRow = (await sendRxLink(blocked.patientId)).id as string;
    const allowedRow = (await sendRxLink(allowed.patientId)).id as string;
    await optOut(blocked.patientId);

    const bodies: string[] = [];
    const net = mswFetch(["control.msg91.com"]);
    const server = setupServer(
      loopbackPassthrough,
      http.post(/control\.msg91\.com/, async ({ request }) => {
        bodies.push(await request.text());
        return HttpResponse.json({ status: "success", request_id: `rq-${letters(6)}` });
      })
    );
    let msg91Requests = 0;
    server.events.on("request:start", ({ request }) => {
      if (!isLoopbackRequest(request)) msg91Requests += 1;
    });
    server.listen({ onUnhandledFrame: "error" });
    try {
      const provider = new Msg91Provider({ authKey: "x", senderId: "synthetic-sender" });
      const silent = recordingProvider();
      await runMessages(
        {
          name: provider.name,
          sendSms: (to, t, p, o) => ([blockedPhone, allowedPhone].includes(to) ? provider : silent).sendSms(to, t, p, o),
          sendWhatsApp: (to, t, p, b, o) =>
            ([blockedPhone, allowedPhone].includes(to) ? provider : silent).sendWhatsApp(to, t, p, b, o),
        },
        `${WORKER}-msw`
      );
    } finally {
      server.close();
      net.restore();
    }

    expect(queueState(blockedRow)).toMatchObject({ status: "cancelled", error: "governance:OPTED_OUT" });
    expect(bodies.some((b) => b.includes(blockedPhone.slice(1)))).toBe(false);
    // Positive control: the same wiring put the allowed row's body on the wire.
    expect(bodies.filter((b) => b.includes(allowedPhone.slice(1)))).toHaveLength(1);
    expect(msg91Requests).toBe(1);
    expect(queueState(allowedRow).status).not.toBe("cancelled");
  });
});
