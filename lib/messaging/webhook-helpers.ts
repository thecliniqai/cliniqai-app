import { createHash, timingSafeEqual } from "node:crypto";
import { serverEnv } from "@/lib/env-server";
import { isOwnBotReplyText } from "./bot-replies";

export type Msg91WebhookEvent =
  | {
      type: "dlr";
      status: "delivered" | "read" | "failed" | "other";
      rawStatus: string;
      requestId: string;
      customerNumber: string;
      deliveredAt?: string;
      readAt?: string;
      reason?: string;
      /** False when the payload carried no `direction` (classified by its status word alone). */
      directionKnown: boolean;
    }
  | {
      type: "inbound";
      from: string;
      body: string;
      buttonId?: string;
      replyMsgId?: string;
      /**
       * MSG91's `requestId` on an inbound reply: the send-response id of OUR message the patient answered, which is what
       * `communication_queue.external_message_id` stores (`replyMsgId` is the WhatsApp WAMID, which no row stores). Set
       * only when it has the strict MSG91 shape (32 hex characters).
       */
      replyRequestId?: string;
      /** The template name of the message answered (`templateName`), when the payload names one. */
      replyTemplateName?: string;
      /** The inbound message's own provider id, when the payload carries a usable one (04-03c dedupe key). */
      messageId?: string;
      /** The provider's time of the message (`ts` / `requestedAt`), unvalidated text; the window uses the earlier of it and now. */
      sentAt?: string;
      action: "confirm" | "cancel" | "reschedule" | "opt_out" | "unhandled";
      rawPayload: unknown;
    }
  | {
      /** Neither a status report nor a positively identified inbound message: answered 200, nothing done. */
      type: "ignored";
      reason: Msg91IgnoreReason;
    };

/**
 * Header that carries the MSG91 webhook secret (P0-03, SEC-19). The secret is never accepted from the query string
 * and the MSG91 API auth key is never accepted as a webhook credential.
 */
export const MSG91_WEBHOOK_SECRET_HEADER = "x-webhook-secret";

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Verifies an inbound MSG91 webhook (P0-03, D6). Reads the secret only from the `x-webhook-secret` header and
 * compares it with `MSG91_WEBHOOK_SECRET` in constant time over SHA-256 digests (equal length, so
 * `timingSafeEqual` never throws and the secret length does not leak). Fails closed: an unset secret rejects every
 * request in every NODE_ENV.
 */
export function verifyMsg91WebhookSecret(headers: Headers): boolean {
  let expected: string | undefined;
  try {
    expected = serverEnv().MSG91_WEBHOOK_SECRET;
  } catch {
    // An environment the schema refuses authenticates nothing (fail closed).
    return false;
  }
  if (!expected) return false;
  const given = headers.get(MSG91_WEBHOOK_SECRET_HEADER);
  if (!given) return false;
  return timingSafeEqual(sha256(given), sha256(expected));
}

/** A provider id usable in a dedupe key: printable, no spaces, bounded. */
const PROVIDER_ID = /^[A-Za-z0-9_.:=+\/-]{1,128}$/;

/** MSG91's send-response `request_id` (stored in `communication_queue.external_message_id`): 32 hex characters. */
const MSG91_REQUEST_ID = /^[0-9a-fA-F]{32}$/;

/**
 * WhatsApp Cloud API message types a customer can send (the `type` of an entry of `messages`). A `reaction` is left out:
 * an emoji on one of our messages is not a reply to act on.
 */
const CUSTOMER_MESSAGE_TYPES = new Set([
  "text",
  "button",
  "interactive",
  "image",
  "video",
  "audio",
  "document",
  "sticker",
  "location",
  "contacts",
]);

/**
 * V2-04 04-03c (P0-12 inbound idempotency, T-04-08): the key under which an MSG91 callback is processed at most once
 * (`public.inbound_webhook_begin('msg91', key)`), or `null` when the callback has no effect to protect.
 *
 * - delivery report → `dlr:<requestId>:<status>` (a repeat of the same report is the same key; `delivered` then `read`
 *   are two keys); `null` without a request id or for a status the route ignores;
 * - inbound message → `in:<message id>` whenever the payload carries the message's own provider id (preferred: the id
 *   names the message, whatever else a retry changes), else `in:sha256:<hex of the raw body>`.
 *
 * The body-hash fallback (04-07a, review B L-5) relies on a provider retry repeating the body byte for byte. The hash
 * covers every field of the body, so any provider timestamp or id field under a name not read below still separates
 * two messages. Only a payload with neither an id nor a timestamp makes two identical texts from one sender (say "hi"
 * twice) one key, and the second is then dropped as a duplicate; the MSG91 inbound id field is to be confirmed against
 * a live payload at the V2-12 staging check (04-03c record), which removes that case.
 *
 * A key longer than 200 characters (the column limit) is replaced by `<prefix>:sha256:<hex>` of itself.
 */
export function inboundDedupeKey(event: Msg91WebhookEvent, rawBody: string): string | null {
  if (event.type === "ignored") return null;
  let key: string;
  if (event.type === "dlr") {
    if (!event.requestId || event.status === "other") return null;
    key = `dlr:${event.requestId}:${event.status}`;
  } else {
    key = event.messageId ? `in:${event.messageId}` : `in:sha256:${sha256Hex(rawBody)}`;
  }
  if (key.length <= 200) return key;
  return `${event.type === "dlr" ? "dlr" : "in"}:sha256:${sha256Hex(key)}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Classifies an inbound message into an actionable command.
 * Strictly gates cancellation to interactive button clicks or button IDs (btn_cancel)
 * to prevent accidental doctor calendar slot release from free text like "2" or "no".
 */
export function parseInboundAction(
  body: string,
  isButtonClicked = false
): "confirm" | "cancel" | "reschedule" | "opt_out" | "unhandled" {
  const normalized = body.trim().toLowerCase();

  // V2-12A 12A-03: "STOP" / "stop reminders" withdraws the reminder consent and opts the patient out of WhatsApp. Only the
  // exact words (spaces collapsed, a trailing full stop or exclamation mark allowed), never a sentence that contains "stop".
  const words = normalized.replace(/[.!]+$/, "").replace(/\s+/g, " ");
  if (words === "stop" || words === "stop reminders" || words === "stop reminder") {
    return "opt_out";
  }

  // Confirmation: button click btn_confirm or affirmative words
  if (
    normalized === "btn_confirm" ||
    (isButtonClicked && normalized === "confirm") ||
    normalized === "confirm" ||
    normalized === "yes" ||
    normalized === "1"
  ) {
    return "confirm";
  }

  // Cancellation: STRICTLY gated to interactive button clicks (btn_cancel or cancel:*)
  // Loose numeric ("2") or text ("no", "2 days") MUST return "unhandled" to route to triage
  if (
    normalized === "btn_cancel" ||
    normalized.startsWith("cancel:") ||
    (isButtonClicked && normalized === "cancel")
  ) {
    return "cancel";
  }

  // Reschedule: button click btn_reschedule or explicit reschedule
  if (
    normalized === "btn_reschedule" ||
    (isButtonClicked && (normalized === "reschedule" || normalized === "3")) ||
    normalized === "reschedule" ||
    normalized === "3"
  ) {
    return "reschedule";
  }

  return "unhandled";
}

/**
 * Machine codes for a callback the route ignores (logged, never the payload or a number). `unknown_shape`: neither a
 * recognisable outbound status report nor a positively identified inbound message.
 */
export type Msg91IgnoreReason =
  | "unknown_shape"
  | "inbound_no_sender"
  | "inbound_no_content"
  | "inbound_wrong_number"
  | "inbound_from_own_number"
  | "inbound_echo";

/**
 * Outbound status words MSG91 (or Meta through it) reports for a message WE sent. Any of these on a callback makes it a
 * status report, never a patient message (fix/msg91-webhook-loop). Only delivered / read / failed change a queue row.
 */
const OUTBOUND_STATUSES = new Set([
  "sent",
  "send",
  "submitted",
  "enqueued",
  "queued",
  "accepted",
  "pending",
  "processing",
  "delivered",
  "read",
  "seen",
  "failed",
  "undelivered",
  "rejected",
  "deleted",
  "expired",
  "clicked",
]);

/** "Delivered", "On Delivered Event", "delivered_event" → "delivered". */
function statusWord(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .toLowerCase()
    .replace(/^on\s+/, "")
    .replace(/[\s_-]*event$/, "")
    .trim();
}

function normaliseDlrStatus(word: string): "delivered" | "read" | "failed" | "other" {
  if (word === "delivered") return "delivered";
  if (word === "read" || word === "seen") return "read";
  if (word === "failed" || word === "undelivered" || word === "rejected") return "failed";
  return "other";
}

/** MSG91 documents `direction` as "1" outbound and "0" inbound; older shapes spell the words. */
function directionOf(value: unknown): "inbound" | "outbound" | "unknown" {
  const v = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim().toLowerCase() : "";
  if (v === "0" || v === "inbound" || v === "incoming") return "inbound";
  if (v === "1" || v === "outbound" || v === "outgoing") return "outbound";
  return "unknown";
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

function digits(value: string): string {
  return value.replace(/\D/g, "");
}

/** The comparable form of a business or customer number: its last ten digits (country code and trunk 0 dropped). */
function national(value: string): string {
  const d = digits(value);
  return d.length > 10 ? d.slice(-10) : d;
}

/** `messages` as MSG91 forwards it from WhatsApp: a JSON string of an array, or the array itself; anything else → []. */
function whatsAppMessages(value: unknown): unknown[] {
  let list: unknown = value;
  if (typeof value === "string") {
    if (!value.trim()) return [];
    try {
      list = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(list) ? list : [];
}

/**
 * fix/msg91-inbound-shape (production, 2026-12-24): MSG91 forwards a quick-reply tap with no `direction` and no
 * `eventName`. Such a callback is a customer message only when its WhatsApp `messages` list carries an entry that the
 * customer wrote: its `from` is the payload's `customerNumber` (same digits), it is not our integrated number, and its
 * `type` is a customer message type. A status callback has no such entry (WhatsApp reports statuses in `statuses`).
 */
function hasCustomerMessageEntry(parsed: Record<string, unknown>, ours: string): boolean {
  const customer = digits(str(parsed.customerNumber) || str(parsed.customer_number));
  if (!customer) return false;
  const integrated = national(str(parsed.integratedNumber) || str(parsed.integrated_number));
  return whatsAppMessages(parsed.messages).some((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const m = entry as Record<string, unknown>;
    const from = digits(str(m.from));
    if (!from || from !== customer) return false;
    if ((ours && national(from) === ours) || (integrated && national(from) === integrated)) return false;
    return typeof m.type === "string" && CUSTOMER_MESSAGE_TYPES.has(m.type.trim().toLowerCase());
  });
}

export interface ParseMsg91Options {
  /** Our WhatsApp integrated number (`MSG91_INTEGRATED_NUMBER`); an inbound message to another number is ignored. */
  integratedNumber?: string;
}

/**
 * Parses an MSG91 WhatsApp webhook body (fix/msg91-webhook-loop, 2026-12-19).
 *
 * MSG91 "Webhook (New)" (msg91.com/help/webhook-new/how-to-receive-whatsapp-delivery-reports-via-webhook-new) sends one
 * JSON shape for every event: `direction` ("1" outbound, "0" inbound), `eventName` (sent / delivered / read / failed;
 * there is no `status` field), `requestId`, `uuid` (the WAMID), `customerNumber` (the patient), `integratedNumber`
 * (ours), `text`, `button`, `contentType`, `replyMsgId`, `reason`. A status report for a message we sent carries the
 * PATIENT's number in `customerNumber` too, so the number alone never says who wrote.
 *
 * Classification, most specific first:
 * 1. `direction` outbound (or any outbound status word without an inbound direction) → delivery report (`dlr`).
 * 2. `direction` inbound, with a sender, content and (when both are known) addressed to our integrated number →
 *    `inbound`. Our own bot copy coming back is ignored (`inbound_echo`).
 * 2b. fix/msg91-inbound-shape (production 2026-12-24): no `direction` and no status word at all, but a WhatsApp
 *    `messages` entry from `customerNumber` (not our number) of a customer message type → the same inbound path and
 *    guards as 2. MSG91 sends a quick-reply tap this way.
 * 3. Anything else → `ignored` (never inbound: an unrecognised callback must not trigger a reply).
 */
export function parseMsg91Payload(rawBody: string, options: ParseMsg91Options = {}): Msg91WebhookEvent {
  let parsed: any = {};

  if (rawBody) {
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      try {
        const formData = new URLSearchParams(rawBody);
        parsed = Object.fromEntries(formData.entries());
      } catch {
        parsed = {};
      }
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { type: "ignored", reason: "unknown_shape" };
  }

  const direction = directionOf(parsed.direction);
  const rawStatus = str(parsed.status) || str(parsed.eventName) || str(parsed.event_name);
  const word = statusWord(parsed.status) || statusWord(parsed.eventName) || statusWord(parsed.event_name);
  const isOutboundStatus = OUTBOUND_STATUSES.has(word);

  if (direction === "outbound" || (direction === "unknown" && isOutboundStatus)) {
    const requestId = (
      str(parsed.request_id) ||
      str(parsed.requestId) ||
      str(parsed.message_uuid) ||
      str(parsed.uuid)
    ).trim();
    const rawCustomer = str(parsed.customer_number) || str(parsed.customerNumber) || str(parsed.recipient_number) || str(parsed.mobile) || str(parsed.to);
    const reason = str(parsed.reason) || str(parsed.error) || str(parsed.error_message) || str(parsed.description);
    return {
      type: "dlr",
      status: normaliseDlrStatus(word),
      rawStatus,
      requestId,
      customerNumber: rawCustomer.replace(/[^\d+]/g, ""),
      deliveredAt: str(parsed.delivered_at) || str(parsed.deliveredAt) || undefined,
      readAt: str(parsed.read_at) || str(parsed.readAt) || undefined,
      reason: reason || undefined,
      directionKnown: direction !== "unknown",
    };
  }

  const ours = national(options.integratedNumber ?? "");

  // fix/msg91-inbound-shape: without a `direction` (absent or empty, never an unrecognised value) and without any status
  // word, only a WhatsApp `messages` entry written by the customer identifies an inbound message.
  const directionAbsent = parsed.direction === undefined || parsed.direction === null || str(parsed.direction).trim() === "";
  const inboundByMessages = direction === "unknown" && directionAbsent && !word && hasCustomerMessageEntry(parsed, ours);
  if (direction !== "inbound" && !inboundByMessages) return { type: "ignored", reason: "unknown_shape" };

  // Inbound customer message: positively identified only.
  const rawFrom = str(parsed.customerNumber) || str(parsed.customer_number) || str(parsed.from) || str(parsed.mobile) || str(parsed.sender);
  const from = rawFrom.replace(/[^\d+]/g, "");
  if (!digits(from)) return { type: "ignored", reason: "inbound_no_sender" };

  const to = national(str(parsed.integratedNumber) || str(parsed.integrated_number));
  if (ours && to && to !== ours) return { type: "ignored", reason: "inbound_wrong_number" };
  if ((ours && national(from) === ours) || (to && national(from) === to)) {
    return { type: "ignored", reason: "inbound_from_own_number" };
  }

  let isButtonClicked = false;
  let buttonId: string | undefined;
  let body = "";

  // 1. Check interactive JSON payload (button_reply)
  if (parsed.interactive) {
    try {
      const interactiveObj =
        typeof parsed.interactive === "string" ? JSON.parse(parsed.interactive) : parsed.interactive;
      if (interactiveObj && interactiveObj.button_reply) {
        buttonId = str(interactiveObj.button_reply.id) || undefined;
        body = str(interactiveObj.button_reply.id) || str(interactiveObj.button_reply.title);
        isButtonClicked = true;
      }
    } catch {
      // Ignore JSON parse error on malformed interactive string
    }
  }

  // 2. Check button JSON payload (MSG91 documents `button` as a stringified {"payload","text"})
  if (!isButtonClicked && parsed.button) {
    try {
      const buttonObj = typeof parsed.button === "string" ? JSON.parse(parsed.button) : parsed.button;
      if (buttonObj && (buttonObj.payload || buttonObj.text || buttonObj.id)) {
        buttonId = str(buttonObj.id) || str(buttonObj.payload) || undefined;
        body = str(buttonObj.id) || str(buttonObj.payload) || str(buttonObj.text);
        isButtonClicked = true;
      }
    } catch {
      // Ignore JSON parse error
    }
  }

  // 3. Check action parameter
  if (!body) {
    const rawAction = typeof parsed.action === "string" ? parsed.action : "";
    if (rawAction.startsWith("btn_")) {
      buttonId = rawAction;
      body = rawAction;
      isButtonClicked = true;
    }
  }

  // 4. Fallback to free text (or a media caption)
  if (!body) body = str(parsed.text) || str(parsed.body) || str(parsed.caption);
  if (!body.trim()) return { type: "ignored", reason: "inbound_no_content" };

  // Loop breaker: our own automatic reply coming back is never a patient's message.
  if (!isButtonClicked && isOwnBotReplyText(body)) return { type: "ignored", reason: "inbound_echo" };

  const replyMsgId =
    parsed.replyMsgId || parsed.reply_msg_id || parsed.context?.id || parsed.context?.message_id || undefined;

  const action = parseInboundAction(body, isButtonClicked);

  // V2-04 04-03c: the inbound message's own id (MSG91 `uuid`, the WAMID); the dedupe key falls back to a hash of the
  // raw body without it. 04-07a (L-5): a numeric id counts as well.
  const rawMessageId = parsed.uuid ?? parsed.message_uuid ?? parsed.messageId ?? parsed.message_id;
  const idText =
    typeof rawMessageId === "number" && Number.isSafeInteger(rawMessageId) && rawMessageId >= 0
      ? String(rawMessageId)
      : rawMessageId;
  const messageId = typeof idText === "string" && PROVIDER_ID.test(idText) ? idText : undefined;

  // fix/msg91-inbound-shape: MSG91's `requestId` on a reply names OUR message it answers (the queue row's
  // external_message_id); used for correlation only in its strict shape. `templateName` is that message's template.
  const rawRequestId = str(parsed.requestId).trim();
  const rawTemplateName = str(parsed.templateName).trim();

  return {
    type: "inbound",
    from,
    body,
    buttonId,
    replyMsgId: typeof replyMsgId === "string" && replyMsgId ? replyMsgId : undefined,
    // Review fix: only a reply (the payload names the message answered) may be correlated by requestId; an unprompted
    // message's requestId is not known to name one of ours.
    replyRequestId:
      typeof replyMsgId === "string" && replyMsgId && MSG91_REQUEST_ID.test(rawRequestId) ? rawRequestId : undefined,
    replyTemplateName: rawTemplateName || undefined,
    messageId,
    sentAt: str(parsed.ts) || str(parsed.requestedAt) || undefined,
    action,
    rawPayload: parsed,
  };
}
