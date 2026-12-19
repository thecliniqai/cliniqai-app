/**
 * fix/msg91-webhook-loop (staging, 2026-12-19). MSG91 "Webhook (New)" sends status callbacks for OUR outbound messages
 * (direction "1", eventName sent / delivered / read / failed, customerNumber = the patient) to the same URL as inbound
 * messages. The parser read them as patient messages, so each queued a "not found" free-text reply; the reply's own
 * `failed` callback (Meta 131047) then queued the next one: a reply every runner pass.
 *
 * Payload shapes follow MSG91's documented samples (msg91.com/help/webhook-new/how-to-receive-whatsapp-delivery-reports-
 * via-webhook-new): every value is a string, `direction` "1"/"0", `eventName` lowercase, `uuid` a WAMID. Synthetic numbers
 * only (the +91 90000000xx range); the integrated number is a synthetic placeholder. Nothing here sends: providers record.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inboundDedupeKey, parseMsg91Payload } from "@/lib/messaging/webhook-helpers";
import { BOT_REPLY_COPY } from "@/lib/messaging/bot-replies";
import * as messagingModule from "@/lib/messaging";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql } from "../helpers/sql";
import { onlyFor, queueState, recordingProvider, runMessages, syntheticMobile } from "../jobs/message-helpers";
import {
  botReplies,
  deleteInboundEvents,
  postMsg91,
  resetUnmatchedThrottle,
  runUnmatchedReplies,
  seedConversation,
  seedSentMessage,
  senderOf,
  useWebhookSecret,
} from "./inbound-helpers";

const OK = { status: 200, text: JSON.stringify({ ok: true }) };
const INTEGRATED = "919000099999";

const keys: string[] = [];
function track<T>(body: T): T {
  const raw = JSON.stringify(body);
  const key = inboundDedupeKey(parseMsg91Payload(raw), raw);
  if (key) keys.push(key);
  return body;
}

function wamid(): string {
  return `wamid.${randomBytes(18).toString("base64").replace(/[^A-Za-z0-9]/g, "")}==`;
}

/** MSG91's documented outbound status-report shape (the "delivered" sample, with the event name swapped). */
function statusReport(customer: string, eventName: string, over: Record<string, string> = {}): Record<string, string> {
  return {
    crqid: "",
    companyId: "100001",
    requestedAt: "2026-12-19T13:18:00+05:30",
    customerNumber: customer,
    content: JSON.stringify({ body_1: { type: "text", text: "synthetic" } }),
    requestId: randomBytes(16).toString("hex"),
    reason: eventName === "failed" ? "131047: Re-engagement message" : "",
    eventName,
    uuid: wamid(),
    integratedNumber: INTEGRATED,
    direction: "1",
    templateName: "",
    templateLanguage: "",
    campaignName: "",
    contentType: "",
    text: "",
    ts: "2026-12-19T13:18:05+05:30",
    ...over,
  };
}

/** MSG91's documented inbound-message shape (note: its sample carries eventName "delivered" too). */
function inboundText(customer: string, text: string, over: Record<string, string> = {}): Record<string, string> {
  return {
    crqid: "",
    companyId: "100001",
    // The provider's message time is "now" (a fixed date would age out of the 24 h window).
    requestedAt: new Date().toISOString(),
    customerNumber: customer,
    requestId: "",
    reason: "",
    eventName: "delivered",
    uuid: wamid(),
    integratedNumber: INTEGRATED,
    direction: "0",
    templateName: "",
    replyMsgId: "",
    customerName: "Synthetic",
    contentType: "text",
    text,
    button: "",
    interactive: "",
    ts: new Date().toISOString(),
    ...over,
  };
}

function unmatchedJobsSince(since: string): number {
  return Number(psql(`select count(*) from ops.jobs where kind = 'message.reply_unmatched' and created_at >= '${since}'::timestamptz`)[0]);
}
function now(): string {
  return psql("select now()")[0];
}
function closeWindow(phone: string): void {
  if (!/^\+91\d{10}$/.test(phone)) throw new Error("closeWindow: not a synthetic E.164 number");
  psql(`delete from ops.whatsapp_service_window where recipient_hash = sha256(convert_to('${phone}', 'UTF8'))`);
}
function windowOpen(phone: string): boolean {
  if (!/^\+91\d{10}$/.test(phone)) throw new Error("windowOpen: not a synthetic E.164 number");
  return psql(`select public.whatsapp_service_window_open('${phone}')`)[0] === "t";
}
function ageWindow(phone: string, hours: number): void {
  if (!/^\+91\d{10}$/.test(phone)) throw new Error("ageWindow: not a synthetic E.164 number");
  psql(
    `update ops.whatsapp_service_window set last_inbound_at = now() - interval '${Math.trunc(hours)} hours' ` +
      `where recipient_hash = sha256(convert_to('${phone}', 'UTF8'))`
  );
}

beforeEach(() => {
  useWebhookSecret();
  vi.stubEnv("MSG91_INTEGRATED_NUMBER", INTEGRATED);
  resetUnmatchedThrottle();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => {
  deleteInboundEvents(keys);
  psql(`delete from ops.jobs where kind = 'message.reply_unmatched' and status in ('pending', 'dead', 'done') and created_at > now() - interval '1 hour' and payload->>'to' like '+9190000000%'`);
});

describe("parser: MSG91 documented shapes", () => {
  it.each(["sent", "delivered", "read", "failed", "enqueued", "Delivered", "On Failed Event"])(
    "an outbound status report (eventName %j) is a delivery report, never inbound",
    (eventName) => {
      const event = parseMsg91Payload(JSON.stringify(statusReport("919000000011", eventName)));
      expect(event.type).toBe("dlr");
    }
  );

  it("maps delivered / read / failed and carries the request id and the machine reason", () => {
    const failed = statusReport("919000000011", "failed");
    expect(parseMsg91Payload(JSON.stringify(failed))).toMatchObject({
      type: "dlr",
      status: "failed",
      requestId: failed.requestId,
      reason: "131047: Re-engagement message",
    });
    expect(parseMsg91Payload(JSON.stringify(statusReport("919000000011", "read")))).toMatchObject({ status: "read" });
    expect(parseMsg91Payload(JSON.stringify(statusReport("919000000011", "sent")))).toMatchObject({ status: "other" });
    // "undelivered" is a failure, not "delivered" (no substring match).
    expect(parseMsg91Payload(JSON.stringify(statusReport("919000000011", "undelivered")))).toMatchObject({ status: "failed" });
  });

  it("a status report without `direction` (parameter list trimmed in the MSG91 panel) is still a delivery report", () => {
    const { direction: _d, ...noDirection } = statusReport("919000000011", "failed");
    expect(parseMsg91Payload(JSON.stringify(noDirection)).type).toBe("dlr");
  });

  it("a documented inbound text (direction 0, eventName delivered) is inbound", () => {
    const event = parseMsg91Payload(JSON.stringify(inboundText("919000000011", "Hi")), { integratedNumber: INTEGRATED });
    expect(event).toMatchObject({ type: "inbound", from: "919000000011", body: "Hi", action: "unhandled" });
  });

  it("a documented quick-reply button (stringified {payload, text}) is inbound", () => {
    const event = parseMsg91Payload(
      JSON.stringify(inboundText("919000000011", "", { contentType: "button", button: JSON.stringify({ payload: "Stop", text: "Stop" }) }))
    );
    expect(event).toMatchObject({ type: "inbound", action: "opt_out" });
  });

  it.each<[string, unknown]>([
    ["no direction, no status", { customerNumber: "919000000011", text: "hello" }],
    ["unknown direction", { direction: "2", customerNumber: "919000000011", text: "hello" }],
    ["an unknown event without direction", { eventName: "url_click", customerNumber: "919000000011", text: "x" }],
    ["a JSON array", [1, 2]],
    ["a JSON string", "just text"],
    ["empty", ""],
  ])("an unrecognised shape (%s) is ignored, never inbound", (_label, body) => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    expect(parseMsg91Payload(raw)).toEqual({ type: "ignored", reason: "unknown_shape" });
    expect(inboundDedupeKey(parseMsg91Payload(raw), raw)).toBeNull();
  });

  it("inbound without content, to another business number, or from our own number is ignored", () => {
    const opts = { integratedNumber: INTEGRATED };
    expect(parseMsg91Payload(JSON.stringify(inboundText("919000000011", "")), opts)).toEqual({ type: "ignored", reason: "inbound_no_content" });
    expect(parseMsg91Payload(JSON.stringify(inboundText("", "hi")), opts)).toEqual({ type: "ignored", reason: "inbound_no_sender" });
    expect(parseMsg91Payload(JSON.stringify(inboundText("919000000011", "hi", { integratedNumber: "919000088888" })), opts)).toEqual({
      type: "ignored",
      reason: "inbound_wrong_number",
    });
    expect(parseMsg91Payload(JSON.stringify(inboundText(INTEGRATED, "hi")), opts)).toEqual({ type: "ignored", reason: "inbound_from_own_number" });
  });

  it("loop breaker: our own bot copy arriving as an inbound text is ignored", () => {
    for (const copy of Object.values(BOT_REPLY_COPY)) {
      expect(parseMsg91Payload(JSON.stringify(inboundText("919000000011", `  ${copy.toUpperCase()} `)))).toEqual({
        type: "ignored",
        reason: "inbound_echo",
      });
    }
  });
});

describe("route on the local stack: status callbacks never queue a reply", () => {
  let providerFactory: { mock: { calls: unknown[] } };
  beforeEach(() => {
    providerFactory = vi.spyOn(messagingModule, "getMessagingProvider");
  });
  afterEach(() => {
    expect(providerFactory).not.toHaveBeenCalled();
  });

  it("delivered, read and failed reports for our message are applied as DLRs and queue no reply", async () => {
    const c = await seedConversation("loop-dlr");
    closeWindow(c.phone);
    const m = await seedSentMessage(c, "appointment_booked");
    const since = now();
    for (const eventName of ["sent", "delivered", "read"]) {
      expect(await postMsg91(track(statusReport(senderOf(c.phone), eventName, { requestId: m.requestId })))).toEqual(OK);
    }
    expect(queueState(m.id).status).toBe("read");
    const m2 = await seedSentMessage(c, "appointment_booked");
    expect(await postMsg91(track(statusReport(senderOf(c.phone), "failed", { requestId: m2.requestId })))).toEqual(OK);
    expect(queueState(m2.id).status).toBe("dead_letter");

    expect(unmatchedJobsSince(since)).toBe(0);
    expect(await botReplies(c.visitId)).toEqual([]);
    // A status callback is not a customer message: it opens no free-text window.
    expect(windowOpen(c.phone)).toBe(false);
  });

  it("an unknown shape is answered 200, recorded nowhere and queues nothing", async () => {
    const since = now();
    const body = { customerNumber: senderOf(syntheticMobile()), text: "hello", someNewField: "x" };
    expect(await postMsg91(body)).toEqual(OK);
    expect(Number(psql(`select count(*) from ops.inbound_webhook_events where received_at >= '${since}'::timestamptz`)[0])).toBe(0);
    expect(unmatchedJobsSince(since)).toBe(0);
  });

  it("a real inbound text still works: it opens the window and queues one unmatched reply", async () => {
    const phone = syntheticMobile();
    closeWindow(phone);
    const since = now();
    expect(await postMsg91(track(inboundText(senderOf(phone), "Is the clinic open today?")))).toEqual(OK);
    expect(windowOpen(phone)).toBe(true);
    expect(unmatchedJobsSince(since)).toBe(1);
  });

  it("two unmatched inbound messages from one number within 24 h produce one reply", async () => {
    const phone = syntheticMobile();
    const since = now();
    expect(await postMsg91(track(inboundText(senderOf(phone), "hello")))).toEqual(OK);
    expect(await postMsg91(track(inboundText(senderOf(phone), "hello again")))).toEqual(OK);
    expect(unmatchedJobsSince(since)).toBe(1);
  });

  it("replay of the staging loop: the reply's failed / sent / delivered callbacks every 3 minutes queue nothing", async () => {
    const phone = syntheticMobile();
    closeWindow(phone);
    const since = now();
    // The staging sequence: our booking message's callbacks, then a stream of `failed` callbacks for each new reply,
    // each with a new requestId and WAMID. The throttle is cleared each time, so only the classification is tested.
    for (const eventName of ["sent", "delivered", "failed", "failed", "failed", "failed", "failed"]) {
      resetUnmatchedThrottle();
      expect(await postMsg91(track(statusReport(senderOf(phone), eventName)))).toEqual(OK);
    }
    // Our own reply text echoed back as an "inbound" message is ignored too.
    resetUnmatchedThrottle();
    expect(await postMsg91(track(inboundText(senderOf(phone), BOT_REPLY_COPY.bot_not_found)))).toEqual(OK);
    expect(unmatchedJobsSince(since)).toBe(0);
    expect(windowOpen(phone)).toBe(false);
  });
});

describe("free-text WhatsApp only inside the 24 h customer-service window (000209)", () => {
  it("enqueue_unmatched_reply_system queues nothing for a number that never wrote to us", async () => {
    const phone = syntheticMobile();
    closeWindow(phone);
    const { data, error } = await getAdminClient().rpc("enqueue_unmatched_reply_system", {
      p_system_actor: "system:messaging_webhook",
      p_to: phone,
      p_template_id: "bot_not_found",
      p_dedupe_key: `bot:window-${randomUUID()}`,
    });
    expect(error).toBeNull();
    expect(data).toBeNull();
  });

  it("a queued unmatched reply whose window has closed by send time is dropped unsent", async () => {
    const phone = syntheticMobile();
    closeWindow(phone);
    const since = now();
    expect(await postMsg91(track(inboundText(senderOf(phone), "hello")))).toEqual(OK);
    expect(unmatchedJobsSince(since)).toBe(1);
    ageWindow(phone, 25);
    const provider = recordingProvider();
    await runUnmatchedReplies(onlyFor(phone, provider), `window-${randomUUID().slice(0, 8)}`);
    expect(provider.calls).toEqual([]);
    expect(psql(`select status || '|' || coalesce(last_error, '') from ops.jobs where kind = 'message.reply_unmatched' and created_at >= '${since}'::timestamptz`)).toEqual([
      "dead|outside_service_window",
    ]);
  });

  it("message.send drops a free-text row outside the window, and still sends a catalogue template to the same number", async () => {
    const c = await seedConversation("loop-window");
    closeWindow(c.phone);
    const marker = `Synthetic ${randomUUID().slice(0, 8)}`;
    const insert = async (templateId: string) => {
      const { data, error } = await getAdminClient()
        .from("communication_queue")
        .insert({
          tenant_id: c.tenantId,
          patient_id: c.patientId,
          appointment_id: c.visitId,
          channel: "whatsapp",
          message_type: templateId,
          template_id: templateId,
          template_params: { patient_name: marker, message: "synthetic" },
          recipient_phone: c.phone,
          status: "pending",
        })
        .select("id")
        .single();
      if (error || !data) throw new Error(`seed queue failed: ${error?.code}`);
      return data.id as string;
    };
    const freeText = await insert("conversational_triage");
    const template = await insert("appointment_booked");
    const provider = recordingProvider();
    await runMessages(onlyFor(c.phone, provider, { patient_name: marker }), `window-${randomUUID().slice(0, 8)}`);
    expect(queueState(freeText)).toMatchObject({ status: "dead_letter", error: "outside_service_window" });
    expect(queueState(template)).toMatchObject({ status: "sent" });
    expect(provider.calls.map((call) => call.templateId)).toEqual(["appointment_booked"]);
  });
});

describe("review fixes (independent + adversarial review)", () => {
  it("the integrated number matches however it is spelled (10 digits, 91…, +91…)", () => {
    const body = JSON.stringify(inboundText("919000000011", "hi", { integratedNumber: "919000099999" }));
    for (const configured of ["9000099999", "919000099999", "+91 90000 99999"]) {
      expect(parseMsg91Payload(body, { integratedNumber: configured }).type).toBe("inbound");
    }
  });

  it("Twilio sends every WhatsApp message as free text, so every Twilio WhatsApp send is window-gated", async () => {
    const { isWhatsAppFreeText } = await import("@/lib/messaging/service-window");
    expect(isWhatsAppFreeText("appointment_booked", "msg91")).toBe(false);
    expect(isWhatsAppFreeText("conversational_triage", "msg91")).toBe(true);
    expect(isWhatsAppFreeText("appointment_booked", "twilio")).toBe(true);
  });

  it("the window matches a stored recipient in any Indian-mobile spelling", async () => {
    const phone = syntheticMobile();
    closeWindow(phone);
    expect(await postMsg91(track(inboundText(senderOf(phone), "hello")))).toEqual(OK);
    const national = phone.slice(-10);
    for (const spelling of [phone, national, `0${national}`, `+91 ${national.slice(0, 5)} ${national.slice(5)}`]) {
      expect(psql(`select public.whatsapp_service_window_open('${spelling}')`)[0], spelling).toBe("t");
    }
  });

  it("an inbound message the provider dates more than 24 h ago (late retry or replay) opens no window and gets no reply", async () => {
    const phone = syntheticMobile();
    closeWindow(phone);
    const since = now();
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    expect(await postMsg91(track(inboundText(senderOf(phone), "hello", { ts: old, requestedAt: old })))).toEqual(OK);
    expect(windowOpen(phone)).toBe(false);
    expect(unmatchedJobsSince(since)).toBe(0);
  });

  it("a message answering one of the bot's own replies (an auto-responder quoting it) queues nothing", async () => {
    const c = await seedConversation("loop-bot-to-bot");
    const botMsgId = wamid();
    const { error } = await getAdminClient().from("communication_queue").insert({
      tenant_id: c.tenantId,
      patient_id: c.patientId,
      appointment_id: c.visitId,
      channel: "whatsapp",
      message_type: "conversational_triage",
      template_id: "conversational_triage",
      recipient_phone: c.phone,
      status: "sent",
      external_message_id: botMsgId,
    });
    if (error) throw new Error(`seed bot reply failed: ${error.code}`);
    const since = now();
    const before = (await botReplies(c.visitId)).length;
    expect(await postMsg91(track(inboundText(senderOf(c.phone), "Auto-reply: we are away", { replyMsgId: botMsgId })))).toEqual(OK);
    expect((await botReplies(c.visitId)).length).toBe(before);
    expect(unmatchedJobsSince(since)).toBe(0);
  });
});
