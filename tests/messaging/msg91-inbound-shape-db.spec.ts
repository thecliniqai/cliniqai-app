/**
 * fix/msg91-inbound-shape (production, 2026-12-24). A patient tapped "Confirm" on an `appointment_booked` template; MSG91
 * POSTed a quick-reply callback with NO `direction` and NO `eventName`, which the parser ignored as `unknown_shape`. The
 * callback names the message answered by `replyMsgId` (the WhatsApp WAMID, stored nowhere) and by `requestId` (MSG91's
 * send-response id of our message, which `communication_queue.external_message_id` stores).
 *
 * `realReply` below has exactly the field set and value formats MSG91 sent (every value a string; `button` and `messages`
 * stringified JSON; `ts` / `requestedAt` in +05:30). Every identifier is synthetic: the parser specs use the PO's
 * synthetic copy of the payload, the route specs synthetic numbers (`syntheticMobile`) and random ids. Nothing sends.
 */
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inboundDedupeKey, parseMsg91Payload } from "@/lib/messaging/webhook-helpers";
import * as messagingModule from "@/lib/messaging";
import { BOT_REPLY_COPY } from "@/lib/messaging/bot-replies";
import { getAdminClient } from "../helpers/supabase-admin";
import { psql } from "../helpers/sql";
import { syntheticMobile } from "../jobs/message-helpers";
import {
  auditCount,
  botReplies,
  deleteInboundEvents,
  deleteReplyJobs,
  keyFor,
  messageJobCount,
  postMsg91,
  replyJob,
  resetUnmatchedThrottle,
  seedConversation,
  senderOf,
  useWebhookSecret,
  visitStatus,
  type Conversation,
} from "./inbound-helpers";

const OK = { status: 200, text: JSON.stringify({ ok: true }) };
/** Synthetic integrated (business) number, in the spelling MSG91 sent. */
const INTEGRATED = "17000000000";

/** The PO's synthetic copy of the production payload, verbatim. */
const PRODUCTION_PAYLOAD = String.raw`{"crqid":"","companyId":"500000","requestedAt":"2026-12-24T12:12:30+05:30","customerNumber":"919876543210","bsuid":"IN.1000000000000000","requestId":"caa59b0ee87a4dadb812c0efed1254b2","reason":"","uuid":"wamid.HBgMOTE5ODc2NTQzMjEwFQIAEhgUM0FEMkVDNjg2QTJCOERCNDNBODUA","integratedNumber":"17000000000","templateName":"appointment_booked","campaignRequestId":"","templateLanguage":"en","replyMsgId":"wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSNTk0ODVCOEEyQjQzQ0NDRkJCAA==","conversationExpTimestamp":"","pluginsource":"","customerName":"Synthetic Patient","contentType":"button","text":"","latitude":"","longitude":"","caption":"","filename":"","url":"","button":"{\"payload\":\"Confirm\",\"text\":\"Confirm\"}","contacts":"","reaction":"","interactive":"","orders":"","paymentStatus":"","messageType":"button","messages":"[{\"context\":{\"from\":\"17000000000\",\"id\":\"wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSNTk0ODVCOEEyQjQzQ0NDRkJCAA==\"},\"from\":\"919876543210\",\"from_user_id\":\"IN.1000000000000000\",\"id\":\"wamid.HBgMOTE5ODc2NTQzMjEwFQIAEhgUM0FEMkVDNjg2QTJCOERCNDNBODUA\",\"timestamp\":\"1798094549\",\"type\":\"button\",\"button\":{\"payload\":\"Confirm\",\"text\":\"Confirm\"}}]","webhookType":"","ts":"2026-12-24T12:12:30+05:30","cleverTapErrorCode":"","cleverTapErrorReason":"","groupId":"","groupName":""}`;

function production(over: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...JSON.parse(PRODUCTION_PAYLOAD), ...over });
}

/** The production payload with another button (top-level `button` and the `messages` entry both). */
function productionButton(label: string): string {
  const base = JSON.parse(PRODUCTION_PAYLOAD) as Record<string, string>;
  const messages = JSON.parse(base.messages) as Array<Record<string, unknown>>;
  messages[0].button = { payload: label, text: label };
  return JSON.stringify({ ...base, button: JSON.stringify({ payload: label, text: label }), messages: JSON.stringify(messages) });
}

function hex32(): string {
  return randomBytes(16).toString("hex");
}
function wamid(): string {
  return `wamid.${randomBytes(24).toString("base64").replace(/[^A-Za-z0-9]/g, "")}`;
}
/** A synthetic number other than `phone`. */
function otherMobile(phone: string): string {
  for (;;) {
    const n = syntheticMobile();
    if (n !== phone) return n;
  }
}
/** "Now" as MSG91 spells it: local India time with a +05:30 offset (the 24 h window reads it). */
function istNow(): string {
  return `${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 19)}+05:30`;
}

interface ReplyOptions {
  /** The patient's international digits (`customerNumber` and the `messages` entry's `from`). */
  customer: string;
  requestId: string;
  templateName?: string;
  /** Button payload / text; with `text` set, a text message instead. */
  button?: string;
  text?: string;
  /** Override the `messages` entry's `from` only. */
  messageFrom?: string;
}

/** A callback with exactly the production field set (no `direction`, no `eventName`). */
function realReply(o: ReplyOptions): Record<string, string> {
  const id = wamid();
  const replied = `${wamid()}==`;
  const at = istNow();
  const isText = o.text !== undefined;
  const entry: Record<string, unknown> = {
    context: { from: INTEGRATED, id: replied },
    from: o.messageFrom ?? o.customer,
    from_user_id: "IN.1000000000000000",
    id,
    timestamp: String(Math.floor(Date.now() / 1000)),
    type: isText ? "text" : "button",
    ...(isText ? { text: { body: o.text } } : { button: { payload: o.button, text: o.button } }),
  };
  return {
    crqid: "",
    companyId: "500000",
    requestedAt: at,
    customerNumber: o.customer,
    bsuid: "IN.1000000000000000",
    requestId: o.requestId,
    reason: "",
    uuid: id,
    integratedNumber: INTEGRATED,
    templateName: o.templateName ?? "appointment_booked",
    campaignRequestId: "",
    templateLanguage: "en",
    replyMsgId: replied,
    conversationExpTimestamp: "",
    pluginsource: "",
    customerName: "Synthetic Patient",
    contentType: isText ? "text" : "button",
    text: isText ? (o.text as string) : "",
    latitude: "",
    longitude: "",
    caption: "",
    filename: "",
    url: "",
    button: isText ? "" : JSON.stringify({ payload: o.button, text: o.button }),
    contacts: "",
    reaction: "",
    interactive: "",
    orders: "",
    paymentStatus: "",
    messageType: isText ? "text" : "button",
    messages: JSON.stringify([entry]),
    webhookType: "",
    ts: at,
    cleverTapErrorCode: "",
    cleverTapErrorReason: "",
    groupId: "",
    groupName: "",
  };
}

const opts = { integratedNumber: INTEGRATED };

describe("parser: the production quick-reply shape (no direction, no eventName)", () => {
  it("the Confirm tap is inbound: action confirm, button id, reply ids, the inbound WAMID as dedupe id", () => {
    const event = parseMsg91Payload(PRODUCTION_PAYLOAD, opts);
    expect(event).toMatchObject({
      type: "inbound",
      from: "919876543210",
      body: "Confirm",
      buttonId: "Confirm",
      action: "confirm",
      replyMsgId: "wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSNTk0ODVCOEEyQjQzQ0NDRkJCAA==",
      replyRequestId: "caa59b0ee87a4dadb812c0efed1254b2",
      replyTemplateName: "appointment_booked",
      messageId: "wamid.HBgMOTE5ODc2NTQzMjEwFQIAEhgUM0FEMkVDNjg2QTJCOERCNDNBODUA",
      sentAt: "2026-12-24T12:12:30+05:30",
    });
    expect(inboundDedupeKey(event, PRODUCTION_PAYLOAD)).toBe("in:wamid.HBgMOTE5ODc2NTQzMjEwFQIAEhgUM0FEMkVDNjg2QTJCOERCNDNBODUA");
    // The +05:30 provider time is a valid instant (the 24 h window takes the earlier of it and now).
    expect(new Date(Date.parse("2026-12-24T12:12:30+05:30")).toISOString()).toBe("2026-12-24T06:42:30.000Z");
  });

  it("is inbound without the integrated-number option too (the recipient check is skipped, as before)", () => {
    expect(parseMsg91Payload(PRODUCTION_PAYLOAD)).toMatchObject({ type: "inbound", action: "confirm" });
  });

  it.each([
    ["Cancel", "cancel"],
    ["Reschedule", "reschedule"],
  ])("the %s tap maps to %s", (label, action) => {
    expect(parseMsg91Payload(productionButton(label), opts)).toMatchObject({ type: "inbound", body: label, buttonId: label, action });
  });

  it("a text reply in the same shape is inbound (\"yes\" confirms)", () => {
    const raw = JSON.stringify(realReply({ customer: "919876543210", requestId: hex32(), text: "yes" }));
    expect(parseMsg91Payload(raw, opts)).toMatchObject({ type: "inbound", body: "yes", action: "confirm", buttonId: undefined });
  });

  it("`messages` as an array (not a string) is read too", () => {
    const base = JSON.parse(PRODUCTION_PAYLOAD) as Record<string, string>;
    const raw = JSON.stringify({ ...base, messages: JSON.parse(base.messages) });
    expect(parseMsg91Payload(raw, opts)).toMatchObject({ type: "inbound", action: "confirm" });
  });

  it.each<[string, Record<string, unknown>]>([
    ["missing messages", { messages: undefined }],
    ["empty messages", { messages: "" }],
    ["messages not JSON", { messages: "[{not json" }],
    ["messages an object, not a list", { messages: JSON.stringify({ from: "919876543210", type: "button" }) }],
    ["an entry from another number", { messages: JSON.stringify([{ from: "919876543299", type: "button" }]) }],
    ["an entry without a type", { messages: JSON.stringify([{ from: "919876543210" }]) }],
    ["an entry of a non-message type", { messages: JSON.stringify([{ from: "919876543210", type: "reaction" }]) }],
    ["a status entry", { messages: JSON.stringify([{ from: "919876543210", type: "status", status: "read" }]) }],
    ["an unrecognised direction value", { direction: "2" }],
    ["an unknown event name", { eventName: "url_click" }],
  ])("not inbound: %s → unknown_shape", (_label, over) => {
    const raw = production(over);
    expect(parseMsg91Payload(raw, opts)).toEqual({ type: "ignored", reason: "unknown_shape" });
    expect(inboundDedupeKey(parseMsg91Payload(raw, opts), raw)).toBeNull();
  });

  it("a message from our own integrated number is ignored, never inbound", () => {
    const own = realReply({ customer: INTEGRATED, requestId: hex32(), button: "Confirm" });
    expect(parseMsg91Payload(JSON.stringify(own), opts).type).toBe("ignored");
    // Our number in the `messages` entry only (customerNumber the patient's) is not a customer message either.
    const ownEntry = realReply({ customer: "919876543210", requestId: hex32(), button: "Confirm", messageFrom: INTEGRATED });
    expect(parseMsg91Payload(JSON.stringify(ownEntry), opts)).toEqual({ type: "ignored", reason: "unknown_shape" });
  });

  it("the existing inbound guards still apply on this path (wrong business number, no content, bot echo)", () => {
    expect(parseMsg91Payload(production({ integratedNumber: "17000000099" }), opts)).toEqual({ type: "ignored", reason: "inbound_wrong_number" });
    expect(parseMsg91Payload(production({ button: "" }), opts)).toEqual({ type: "ignored", reason: "inbound_no_content" });
    const echo = realReply({ customer: "919876543210", requestId: hex32(), text: BOT_REPLY_COPY.bot_not_found });
    expect(parseMsg91Payload(JSON.stringify(echo), opts)).toEqual({ type: "ignored", reason: "inbound_echo" });
  });

  it.each(["sent", "delivered", "read", "failed"])(
    "a DLR-like payload (eventName %j) carrying a messages entry stays a delivery report, with or without direction",
    (eventName) => {
      for (const direction of [undefined, "1"]) {
        const raw = production({ eventName, direction });
        expect(parseMsg91Payload(raw, opts)).toMatchObject({ type: "dlr", requestId: "caa59b0ee87a4dadb812c0efed1254b2" });
      }
    }
  );

  it("replyRequestId is set only on a reply (replyMsgId present)", () => {
    expect(parseMsg91Payload(production({ replyMsgId: "" }), opts)).toMatchObject({ type: "inbound", replyRequestId: undefined });
  });

  it("replyRequestId is set only for the strict 32-hex request id", () => {
    for (const requestId of ["", "msg91-wa-1798094549", "caa59b0ee87a4dadb812c0efed1254b", "caa59b0ee87a4dadb812c0efed1254b2'", "x".repeat(32)]) {
      expect(parseMsg91Payload(production({ requestId }), opts)).toMatchObject({ type: "inbound", replyRequestId: undefined });
    }
  });
});

const keys: string[] = [];
const unmatchedKeys: string[] = [];
function track<T>(body: T): T {
  const raw = JSON.stringify(body);
  const key = inboundDedupeKey(parseMsg91Payload(raw), raw);
  if (key) keys.push(key);
  return body;
}

/** The conversation's booking message as production stores it: external_message_id = MSG91's 32-hex request id. */
async function withRequestId(c: Conversation): Promise<string> {
  const requestId = hex32();
  const { error } = await getAdminClient().from("communication_queue").update({ external_message_id: requestId }).eq("id", c.queueId);
  if (error) throw new Error(`queue update failed: ${error.code}`);
  return requestId;
}

function optedOut(patientId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(patientId)) throw new Error("optedOut: not a uuid");
  return psql(`select whatsapp_opt_out from public.patients where id = '${patientId}'`)[0];
}

describe("route on the local stack: the production shape correlates by requestId", () => {
  let providerFactory: { mock: { calls: unknown[] } };
  beforeEach(() => {
    useWebhookSecret();
    vi.stubEnv("MSG91_INTEGRATED_NUMBER", INTEGRATED);
    resetUnmatchedThrottle();
    providerFactory = vi.spyOn(messagingModule, "getMessagingProvider");
  });
  afterEach(() => {
    expect(providerFactory).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  afterAll(() => {
    deleteInboundEvents(keys);
    deleteReplyJobs(unmatchedKeys);
  });

  it("Confirm: the booked visit is confirmed, audited once and the confirmation reply is queued to the stored number", async () => {
    const c = await seedConversation("shape-confirm");
    const requestId = await withRequestId(c);
    expect(await postMsg91(track(realReply({ customer: senderOf(c.phone), requestId, button: "Confirm" })))).toEqual(OK);
    expect(await visitStatus(c.visitId)).toBe("confirmed");
    expect(await auditCount(c.visitId, "appointment_confirmed_whatsapp")).toBe(1);
    const replies = await botReplies(c.visitId);
    expect(replies.map((r) => [r.templateId, r.recipient, r.status])).toEqual([["appointment_confirmed_ack", c.phone, "pending"]]);
    expect(messageJobCount(replies[0].id)).toBe(1);
    // The reply opened the 24 h window for the free-text acknowledgement.
    expect(psql(`select public.whatsapp_service_window_open('${c.phone}')`)[0]).toBe("t");
  });

  it("Cancel and Reschedule taps act on the visit too", async () => {
    const a = await seedConversation("shape-cancel");
    const ra = await withRequestId(a);
    expect(await postMsg91(track(realReply({ customer: senderOf(a.phone), requestId: ra, button: "Cancel" })))).toEqual(OK);
    expect(await visitStatus(a.visitId)).toBe("cancelled");
    expect((await botReplies(a.visitId)).map((r) => r.templateId)).toEqual(["appointment_cancelled_ack"]);

    const b = await seedConversation("shape-resched");
    const rb = await withRequestId(b);
    expect(await postMsg91(track(realReply({ customer: senderOf(b.phone), requestId: rb, button: "Reschedule" })))).toEqual(OK);
    expect((await botReplies(b.visitId)).map((r) => r.templateId)).toEqual(["appointment_reschedule_link"]);
  });

  it.each<[string, (c: Conversation, requestId: string) => ReplyOptions]>([
    ["a different sender number", (c, requestId) => {
      return { customer: senderOf(otherMobile(c.phone)), requestId, button: "Confirm" };
    }],
    ["a requestId matching no row", (c) => ({ customer: senderOf(c.phone), requestId: hex32(), button: "Confirm" })],
    ["a templateName that is not the row's template", (c, requestId) => ({ customer: senderOf(c.phone), requestId, button: "Confirm", templateName: "appointment_reminder" })],
  ])("unmatched (%s): the visit is unchanged and only the tenant-less not-found reply is queued", async (_label, build) => {
    const c = await seedConversation("shape-unmatched");
    const requestId = await withRequestId(c);
    const body = track(realReply(build(c, requestId)));
    expect(await postMsg91(body)).toEqual(OK);
    expect(await visitStatus(c.visitId)).toBe("booked");
    expect(await botReplies(c.visitId)).toEqual([]);
    expect(await auditCount(c.visitId, "appointment_confirmed_whatsapp")).toBe(0);
    const replyKey = `bot:${keyFor(body)}:bot_not_found`;
    unmatchedKeys.push(replyKey);
    expect(replyJob(replyKey)).toMatchObject({ status: "pending" });
  });

  it("an SMS row with the same request id is never a WhatsApp reply's target", async () => {
    const c = await seedConversation("shape-sms");
    const requestId = await withRequestId(c);
    const { error } = await getAdminClient().from("communication_queue").update({ channel: "sms" }).eq("id", c.queueId);
    if (error) throw new Error(`queue update failed: ${error.code}`);
    expect(await postMsg91(track(realReply({ customer: senderOf(c.phone), requestId, button: "Confirm" })))).toEqual(OK);
    expect(await visitStatus(c.visitId)).toBe("booked");
  });

  it("STOP correlated by requestId opts the patient out; from another number it changes nothing", async () => {
    const c = await seedConversation("shape-stop");
    const requestId = await withRequestId(c);
    expect(await postMsg91(track(realReply({ customer: senderOf(otherMobile(c.phone)), requestId, button: "Stop" })))).toEqual(OK);
    expect(optedOut(c.patientId)).toBe("f");
    expect(await postMsg91(track(realReply({ customer: senderOf(c.phone), requestId, text: "STOP" })))).toEqual(OK);
    expect(optedOut(c.patientId)).toBe("t");
    expect(
      psql(
        `select status || '|' || evidence from public.consent_records ` +
          `where patient_id = '${c.patientId}' and consent_type = 'appointment_communications'`
      )
    ).toEqual(["withdrawn|patient_reply"]);
  });

  it.each<[string, (c: Conversation, requestId: string) => Record<string, string>]>([
    ["a templateName mismatch", (c, requestId) => realReply({ customer: senderOf(c.phone), requestId, templateName: "appointment_reminder", text: "STOP" })],
    ["a requestId matching no row", (c) => realReply({ customer: senderOf(c.phone), requestId: hex32(), text: "STOP" })],
    ["no reply context at all", (c, requestId) => ({ ...realReply({ customer: senderOf(c.phone), requestId, text: "STOP" }), replyMsgId: "" })],
  ])("a STOP that correlates to no row (%s) is still honoured by the sender's own number, never dropped", async (_label, build) => {
    const c = await seedConversation("shape-stop-fallback");
    const requestId = await withRequestId(c);
    expect(await postMsg91(track(build(c, requestId)))).toEqual(OK);
    expect(optedOut(c.patientId)).toBe("t");
  });

  it("an unprompted text (no replyMsgId) is never correlated by requestId alone", async () => {
    const c = await seedConversation("shape-noctx");
    const requestId = await withRequestId(c);
    const body = track({ ...realReply({ customer: senderOf(c.phone), requestId, text: "1" }), replyMsgId: "" });
    expect(await postMsg91(body)).toEqual(OK);
    expect(await visitStatus(c.visitId)).toBe("booked");
    expect(await botReplies(c.visitId)).toEqual([]);
    const replyKey = `bot:${keyFor(body)}:bot_not_found`;
    unmatchedKeys.push(replyKey);
    expect(replyJob(replyKey)).toMatchObject({ status: "pending" });
  });

  it("a reply whose requestId names one of the bot's own replies queues nothing", async () => {
    const c = await seedConversation("shape-bot");
    const botRequestId = hex32();
    const { error } = await getAdminClient().from("communication_queue").insert({
      tenant_id: c.tenantId,
      patient_id: c.patientId,
      appointment_id: c.visitId,
      channel: "whatsapp",
      message_type: "conversational_triage",
      template_id: "conversational_triage",
      recipient_phone: c.phone,
      status: "sent",
      external_message_id: botRequestId,
    });
    if (error) throw new Error(`seed bot reply failed: ${error.code}`);
    // Whatever templateName the payload names (none, or another template), the loop breaker ignores it.
    for (const templateName of ["", "appointment_booked"]) {
      resetUnmatchedThrottle();
      const body = track(realReply({ customer: senderOf(c.phone), requestId: botRequestId, templateName, text: "Auto-reply: away" }));
      expect(await postMsg91(body)).toEqual(OK);
      expect(await botReplies(c.visitId)).toEqual([]);
      expect(replyJob(`bot:${keyFor(body)}:bot_not_found`)).toBeNull();
    }
  });
});
