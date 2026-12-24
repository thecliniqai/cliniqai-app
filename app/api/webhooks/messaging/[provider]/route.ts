import { NextRequest, NextResponse } from "next/server";
import {
  AppointmentNotCancellableError,
  cancelAppointment,
  generateRescheduleToken,
  RescheduleNotActionableError,
  type AppointmentSystemContext,
} from "@/features/appointments/system";
import { getSystemDb } from "@/lib/supabase/system";
import { EnqueueError, enqueueMessageAsSystem, enqueueUnmatchedReplyAsSystem } from "@/lib/jobs/enqueue";
import { toIndianMobileE164FromInternational, toIndianMobileE164Strict } from "@/lib/utils/phone";
import {
  inboundDedupeKey,
  parseMsg91Payload,
  verifyMsg91WebhookSecret,
  type Msg91WebhookEvent,
} from "@/lib/messaging/webhook-helpers";
import { BOT_RESCHEDULE_LINK_PREFIX, BOT_REPLY_COPY } from "@/lib/messaging/bot-replies";
import { recordWhatsAppInbound } from "@/lib/messaging/service-window";
import { serverEnv } from "@/lib/env-server";
import { errorTag, log } from "@/lib/log";
import { getRequestId } from "@/lib/log/request-id";

/**
 * Inbound messaging webhook (P0-03). Only `msg91` exists: every other provider value (dev, twilio, gupshup, unknown)
 * and every method other than POST answers 404 with an empty body (default deny, D5/D6). A missing or wrong
 * `x-webhook-secret` header answers 401 before any database access. Responses never carry ids, tokens or URLs.
 *
 * V2-04 04-03c (P0-12; R-25; T-04-08):
 * - Exactly-once effect: after the secret check the callback's key (`inboundDedupeKey`: `dlr:<requestId>:<status>`, or
 *   the inbound message's id / a hash of the raw body) is claimed with `inbound_webhook_begin('msg91', key)`. A provider
 *   retry of a callback that finished answers 200 with no side effect; one arriving while another instance still
 *   processes it answers 503 with `Retry-After` (04-07a M-INBOUND), so the provider tries again later and a first
 *   attempt that then fails is not lost. An exception marks the key `failed` and answers 500, so MSG91 retries.
 * - 04-07a M-INBOUND: a transient failure of any effect (the cancel, a queued reply, a front-desk note) throws, so the
 *   key is `failed` and the callback is processed again. Only a business no-op (the visit is no longer actionable) or a
 *   permanent refusal of a reply (the stored recipient is no longer the patient's number) is recorded as handled. A
 *   retry is safe because every effect is status-guarded or deduplicated: visit updates filter on status, a cancel
 *   records its callback key (`metadata.cancel_source_key`), replies carry `bot:<key>:<template>` and front-desk notes
 *   carry `metadata.inbound_key`.
 * - Delivery reports go through `communication_queue_apply_dlr` (monotonic status + audit row in one transaction).
 * - fix/msg91-webhook-loop (2026-12-19): only a positively identified inbound message (MSG91 `direction` "0", a sender,
 *   content, addressed to our integrated number) reaches the bot. Status callbacks for our own messages (direction "1",
 *   eventName sent / delivered / read / failed) are delivery reports, and any other shape is ignored (200, a machine code
 *   in the log). Before, a `failed` callback for the bot's own reply read as a patient message and queued another reply,
 *   every runner pass. The unmatched reply is also limited to one per number per 24 h in the database.
 * - No bot reply is sent here: replies are queued (`enqueueMessageAsSystem`, visible in the communication log, or
 *   `enqueueUnmatchedReplyAsSystem` for a sender no patient matches) and the job runner sends them.
 */
const ACCEPTED_PROVIDER = "msg91";

const OK = () => NextResponse.json({ ok: true }, { status: 200 });
const notFound = () => new NextResponse(null, { status: 404 });

type SystemDb = AppointmentSystemContext["db"];
type Outcome = "processed" | "ignored";

async function handleMsg91Webhook(req: NextRequest) {
  if (!verifyMsg91WebhookSecret(req.headers)) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  const rawBody = await req.text();
  const event = parseMsg91Payload(rawBody, { integratedNumber: ourIntegratedNumber() });
  if (event.type === "ignored") {
    // Answered 200 so MSG91 neither retries nor pauses the webhook; nothing is read or written. Code only, no payload.
    // A message to another business number means MSG91_INTEGRATED_NUMBER is misconfigured: every reply would be lost.
    const entry = { event: "messaging.inbound.ignored" as const, code: event.reason, requestId: await getRequestId() };
    if (event.reason === "inbound_wrong_number") log.warn(entry);
    else log.info(entry);
    return OK();
  }
  if (event.type === "dlr" && !event.directionKnown) {
    // MSG91's inbound payload carries eventName "delivered" too: without `direction` an inbound message would read as a
    // report, so the webhook's parameter list must keep `direction`. Visible in the logs (code only).
    log.warn({ event: "messaging.dlr.direction_missing", requestId: await getRequestId() });
  }
  const key = inboundDedupeKey(event, rawBody);
  // A delivery report without a request id, or with a status nothing acts on, has no effect to protect.
  if (!key) return OK();

  // Allow-listed system path (ADR-0005 D2): opened only after the secret check above.
  const supabase: SystemDb = getSystemDb("webhook.messaging_inbound");
  const requestId = await getRequestId();

  const { data: claim, error: beginError } = await supabase.rpc("inbound_webhook_begin", {
    p_provider: "msg91",
    p_dedupe_key: key,
  });
  if (beginError) {
    log.error({ event: "messaging.inbound.dedupe_failed", code: errorTag(beginError), requestId });
    return NextResponse.json({ ok: false }, { status: 500 });
  }
  if (claim === "in_flight") {
    // Another instance is processing this callback: ask the provider to come back rather than report it handled.
    log.info({ event: "messaging.inbound.duplicate", reason: "in_flight", requestId });
    return NextResponse.json({ ok: false }, { status: 503, headers: { "Retry-After": "60" } });
  }
  if (claim !== "process") {
    log.info({ event: "messaging.inbound.duplicate", reason: "key_seen", requestId });
    return OK();
  }

  try {
    if (event.type === "inbound") {
      // A real customer message opens the 24 h window in which free-text replies may go to this number (000209). A
      // status callback never reaches here. A failure throws: the callback is processed again.
      const sender = toIndianMobileE164FromInternational(event.from);
      if (sender) await recordWhatsAppInbound(supabase, sender, event.sentAt);
    }
    const outcome = event.type === "dlr" ? await applyDeliveryReport(supabase, event) : await handleInboundAction(supabase, event, key);
    await finish(supabase, key, outcome);
    return OK();
  } catch (err) {
    log.error({ event: "messaging.inbound.failed", code: errorTag(err), requestId });
    try {
      await finish(supabase, key, "failed");
    } catch (finishErr) {
      // The key stays unfinished: the next delivery reprocesses it after 5 minutes.
      log.error({ event: "messaging.inbound.finish_failed", code: errorTag(finishErr), requestId });
    }
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}

/** Our WhatsApp integrated number; unset → the parser skips the recipient check (the SMS sender id is not it). */
function ourIntegratedNumber(): string | undefined {
  try {
    return serverEnv().MSG91_INTEGRATED_NUMBER || undefined;
  } catch {
    return undefined;
  }
}

async function finish(supabase: SystemDb, key: string, outcome: Outcome | "failed") {
  const { error } = await supabase.rpc("inbound_webhook_finish", {
    p_provider: "msg91",
    p_dedupe_key: key,
    p_outcome: outcome,
  });
  if (error) throw error;
}

const URGENT_MESSAGE_TYPES = ["appointment_booked", "appointment_rescheduled", "appointment_reminder"];
const REASON_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The receptionist's note for an urgent message that failed (no phone number; the reason is a machine code). */
function dlrFailedCopy(reasonCode: string): string {
  return `A WhatsApp appointment message could not be delivered to a patient. Check the patient's number in the schedule. Reason: ${reasonCode}`;
}

/**
 * 12A-03: a "STOP" / "stop reminders" reply. Routed only by the queue row the patient answered (`findRepliedMessage`) and only from the number
 * that message went to (AR-L1); the clinic's access level does not matter (a withdrawal is always honoured). The RPC sets
 * `whatsapp_opt_out` and appends a withdrawn `appointment_communications` record with evidence `patient_reply`; queued messages are then
 * cancelled when the sender claims them. No reply is queued (the patient just opted out). A STOP that correlates to no row (or to a
 * row sent to another number) is honoured by the sender's own number instead (fix/msg91-inbound-shape review), never dropped.
 */
async function applyOptOutReply(supabase: SystemDb, event: Extract<Msg91WebhookEvent, { type: "inbound" }>): Promise<Outcome> {
  if (event.replyMsgId || event.replyRequestId) {
    const queued = await findRepliedMessage(supabase, event);
    if (queued && isSameMobile(event.from, queued.recipient_phone)) {
      const { data, error: rpcError } = await (supabase as unknown as {
        rpc: (n: "record_patient_reply_opt_out", a: { p_system_actor: string; p_queue_id: string }) => Promise<{ data: unknown; error: unknown }>;
      }).rpc("record_patient_reply_opt_out", { p_system_actor: "system:messaging_webhook", p_queue_id: queued.id });
      if (rpcError) throw rpcError;
      return (data as { applied?: boolean } | null)?.applied ? "processed" : "ignored";
    }
    // fix/msg91-inbound-shape (review): a STOP whose message cannot be correlated to a row sent to this number is not
    // dropped: it falls through to the sender's-number opt-out below, which acts only on patients messaged at that number.
  }
  // 12A-06a M-7: a plain "STOP" (not a reply to a message) is honoured by the sender's number: every patient whose own or
  // guardian number it is and who was sent a WhatsApp message there is opted out (any clinic). No reply, no number in logs.
  const sender = toIndianMobileE164FromInternational(event.from);
  if (!sender) return "ignored";
  const { data, error: rpcError } = await (supabase as unknown as {
    rpc: (n: "record_patient_reply_opt_out_by_number", a: { p_system_actor: string; p_sender: string }) => Promise<{ data: unknown; error: unknown }>;
  }).rpc("record_patient_reply_opt_out_by_number", { p_system_actor: "system:messaging_webhook", p_sender: sender });
  if (rpcError) throw rpcError;
  return (data as { applied?: boolean } | null)?.applied ? "processed" : "ignored";
}

/**
 * Branch A: delivery reports (Decision D-06, Peer Review Findings 3, 4, 6). One RPC applies the monotonic transition
 * and its audit row; a report that changes nothing (unknown id, a repeat, `delivered` after `read`, `failed` after
 * `delivered`) is `ignored`. The urgent-failure note is written only when a `failed` report was applied.
 */
async function applyDeliveryReport(
  supabase: SystemDb,
  event: Extract<Msg91WebhookEvent, { type: "dlr" }>
): Promise<Outcome> {
  const status = event.status as "delivered" | "read" | "failed";
  const at = status === "delivered" ? event.deliveredAt : status === "read" ? event.readAt : undefined;
  const atMs = at ? Date.parse(at) : Number.NaN;
  const { data, error } = await supabase.rpc("communication_queue_apply_dlr", {
    p_external_message_id: event.requestId,
    p_status: status,
    p_at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : (null as unknown as string),
    // The provider's reason is stored only when it is a machine code (error_message holds codes, never free text).
    p_reason_code: event.reason && REASON_CODE.test(event.reason) ? event.reason : (null as unknown as string),
  });
  if (error) throw error;
  // A report for an id no row carries yet is kept by the RPC (`kept: true`) and applied when the sender's finish writes
  // the id (04-07a); there is nothing more to do here for it.
  const applied = (data ?? {}) as {
    applied?: boolean;
    tenant_id?: string;
    message_type?: string;
    recipient_phone?: string | null;
  };
  if (!applied.applied) return "ignored";

  // Urgent notification alert to receptionist (Peer Review Finding 4: category: 'system'). 12A-03 (04 hand-off): the copy carries no
  // phone number (personal data in a notification every receptionist reads). 04-07a (review B L-6): the reason is a machine code, never
  // the provider's free text.
  if (status === "failed" && applied.tenant_id && URGENT_MESSAGE_TYPES.includes(applied.message_type ?? "")) {
    const reasonCode = event.reason && REASON_CODE.test(event.reason) ? event.reason : "unreachable";
    const { error: noteError } = await supabase.from("in_app_notifications").insert({
      tenant_id: applied.tenant_id,
      recipient_role: "receptionist",
      category: "system", // Constraint check: ('clinical', 'queue', 'billing', 'system')
      event_type: "whatsapp_delivery_failed",
      title: "WhatsApp Delivery Failed",
      message: dlrFailedCopy(reasonCode),
      link_url: "/schedule",
    });
    // Not retried (the transition is applied; a retry would see a repeat): logged.
    if (noteError) log.warn({ event: "messaging.dlr_note.failed", code: errorTag(noteError) });
  }
  return "processed";
}

/** The queue-row fields a reply's correlation reads. */
interface RepliedMessage {
  id: string;
  tenant_id: string | null;
  appointment_id: string | null;
  recipient_phone: string | null;
  template_id: string | null;
}

/**
 * The one queue row with `external_message_id = id` (bound with `.eq`, never a PostgREST filter string), or null when
 * none or more than one row carries it (an ambiguous id correlates nothing). A database error throws (M-INBOUND: the
 * callback is processed again).
 */
async function queueRowByExternalId(
  supabase: SystemDb,
  id: string,
  channel?: "whatsapp"
): Promise<RepliedMessage | null> {
  // nosemgrep: admin-query-without-tenant -- provider correlation id; the tenant is read from the matched row
  let query = supabase
    .from("communication_queue")
    .select("id, tenant_id, appointment_id, recipient_phone, template_id")
    .eq("external_message_id", id);
  if (channel) query = query.eq("channel", channel);
  const { data, error } = await query.limit(2);
  if (error) throw error;
  const rows = (data ?? []) as RepliedMessage[];
  return rows.length === 1 && rows[0].id ? rows[0] : null;
}

/**
 * The queue row of OUR message an inbound reply answers (P0-03, SEC-04/SEC-19; fix/msg91-inbound-shape), shared by the
 * bot actions and the STOP path:
 * 1. by `replyMsgId` (the WAMID of the message answered), as before;
 * 2. else by the inbound payload's `requestId` (MSG91 repeats the send-response id of the message answered, which is what
 *    `external_message_id` stores; only its strict 32-hex shape reaches here). On this path the row must be a WhatsApp
 *    message and, when the payload names a `templateName`, that name must be the row's `template_id` (the catalogue name
 *    the MSG91 provider sends as the template name); otherwise nothing is correlated.
 * The caller still checks the bot-reply target, the sender against `recipient_phone`, the tenant-scoped visit, the
 * patient's status and the clinic's access.
 */
async function findRepliedMessage(
  supabase: SystemDb,
  event: Extract<Msg91WebhookEvent, { type: "inbound" }>
): Promise<RepliedMessage | null> {
  if (event.replyMsgId) {
    const byWamid = await queueRowByExternalId(supabase, event.replyMsgId);
    if (byWamid) return byWamid;
  }
  if (!event.replyRequestId) return null;
  const byRequestId = await queueRowByExternalId(supabase, event.replyRequestId, "whatsapp");
  if (!byRequestId) return null;
  // A reply to one of the bot's own replies is returned whatever its templateName, so the caller ignores it (the loop
  // breaker) rather than answering it as unmatched.
  if (BOT_REPLY_TEMPLATE_IDS.has(byRequestId.template_id ?? "")) return byRequestId;
  if (event.replyTemplateName && event.replyTemplateName !== byRequestId.template_id) return null;
  return byRequestId;
}

/**
 * Resolves the visit a reply refers to. Only the message correlation is used (`findRepliedMessage`; P0-03,
 * SEC-04/SEC-19), and the visit is then read inside the queue row's tenant. There is no phone-number fallback, and
 * (04-07a, review B L-2) no metadata fallback: only the row's `appointment_id` column, which the enqueue RPC checked
 * against the patient, names the visit. The visit is returned in any status; the caller decides what a status allows.
 */
async function resolveAppointmentByReply(
  supabase: SystemDb,
  event: Extract<Msg91WebhookEvent, { type: "inbound" }>
) {
  const queueItem = await findRepliedMessage(supabase, event);
  const from = event.from;

  if (!queueItem?.tenant_id) return null;
  // fix/msg91-webhook-loop (adversarial review 1): a message answering one of the bot's OWN replies (an auto-responder
  // quoting it) is never correlated, so a bot cannot drive another bot reply about the visit.
  if (BOT_REPLY_TEMPLATE_IDS.has(queueItem.template_id ?? "")) return BOT_REPLY_TARGET;

  // AR-L1: the reply must come from the number the message was sent to; otherwise it is treated as unmatched.
  if (!isSameMobile(from, queueItem.recipient_phone)) return null;

  const appointmentId = queueItem.appointment_id;
  if (!appointmentId) return null;

  const { data: visit } = await supabase
    .from("visits")
    .select("*, patient:patients(*)")
    .eq("id", appointmentId)
    .eq("tenant_id", queueItem.tenant_id)
    .maybeSingle();

  if (!visit) return null;
  // V2-13 13-02: a restricted or erased patient's reply is unmatched (it changes nothing in their record).
  const patient = visit.patient as { status?: string | null; erased_at?: string | null } | null;
  if (patient?.status === "restricted" || patient?.status === "erased" || patient?.erased_at) return null;
  return { visit, recipientPhone: queueItem.recipient_phone as string };
}

/**
 * V2-05 05-12 (ACC L-3): the clinic's access level through the system lookup (fail closed: an error reads as not full,
 * so the reply is treated as unmatched and changes nothing).
 */
async function clinicIsFull(supabase: SystemDb, tenantId: string): Promise<boolean> {
  const { data, error } = await (supabase as unknown as {
    rpc: (n: "tenant_access_for_system", a: { p_tenant: string }) => Promise<{ data: unknown; error: unknown }>;
  }).rpc("tenant_access_for_system", { p_tenant: tenantId });
  if (error) {
    log.error({ event: "messaging.inbound_access_lookup.failed", code: errorTag(error), requestId: await getRequestId() });
    return false;
  }
  if (data !== "full") log.info({ event: "messaging.inbound.clinic_unavailable", tenantId });
  return data === "full";
}

/**
 * True when the inbound sender and the stored recipient are the same Indian mobile in full E.164 (+91 and [6-9] + 9
 * digits). AR2-L3: country code included, so a foreign number ending in the same 10 digits (`+1 917 123 4567` vs
 * `9171234567`) never matches. AR3-N3: the sender must carry the country code itself; a bare 10-digit sender is
 * refused, so `+65 9123 4567` (international digits `6591234567`) never reads as `+916591234567`.
 */
function isSameMobile(from: string | null | undefined, recipient: string | null | undefined): boolean {
  const x = toIndianMobileE164FromInternational(from);
  return x !== null && x === toIndianMobileE164Strict(recipient);
}

/** AR2-L4: a patient reply may only confirm, cancel or reschedule a visit that has not started. */
const PATIENT_ACTIONABLE_STATUSES = ["booked", "confirmed"] as const;

function isPatientActionable(status: string | null | undefined): boolean {
  return (PATIENT_ACTIONABLE_STATUSES as readonly string[]).includes(status ?? "");
}

/** The templates of the bot's own replies (never a correlation target for an inbound message). */
const BOT_REPLY_TEMPLATE_IDS: ReadonlySet<string> = new Set([
  "appointment_confirmed_ack",
  "appointment_cancelled_ack",
  "appointment_reschedule_link",
  "conversational_triage",
  "bot_not_found",
]);
/** resolveAppointmentByReply's answer for a message that replies to a bot reply: ignored, nothing queued. */
const BOT_REPLY_TARGET = "bot_reply_target" as const;

type BotReplyTemplate =
  | "appointment_confirmed_ack"
  | "appointment_cancelled_ack"
  | "appointment_reschedule_link"
  | "conversational_triage";

/**
 * True for an enqueue refusal that a retry cannot change (the subject or recipient no longer qualifies, a template the
 * RPC refuses): logged and treated as handled. Anything else (a database or network error) is transient.
 */
function isPermanentEnqueueRefusal(err: unknown): boolean {
  return err instanceof EnqueueError && ["NOT_FOUND", "VALIDATION_FAILED", "FORBIDDEN"].includes(err.appError.code);
}

/**
 * Queues one bot reply to the number the message was sent to (AR-L1) through the system enqueue RPC (R-25: it appears
 * in the communication log; the runner sends it). `bot:<key>:<template>` makes a reprocessed callback queue it once.
 * 04-07a M-INBOUND: a transient failure throws (the callback is processed again); a permanent refusal is logged.
 */
async function queueReply(
  supabase: SystemDb,
  key: string,
  appointment: { id: string; patient_id: string },
  replyTo: string,
  templateId: BotReplyTemplate,
  templateParams: Record<string, string>
) {
  try {
    await enqueueMessageAsSystem(
      supabase,
      {
        patientId: appointment.patient_id,
        visitId: appointment.id,
        channel: "whatsapp",
        messageType: templateId,
        templateId,
        templateParams,
        recipientPhone: replyTo,
        dedupeKey: `bot:${key}:${templateId}`,
      },
      "system:messaging_webhook"
    );
  } catch (err) {
    log.error({ event: "messaging.inbound_reply.enqueue_failed", code: errorTag(err), requestId: await getRequestId() });
    if (!isPermanentEnqueueRefusal(err)) throw err;
  }
}

interface FrontDeskNote {
  tenant_id: string;
  event_type: "reschedule_requested" | "inbound_whatsapp_reply";
  title: string;
  message: string;
  link_url: string;
}

/**
 * Writes one receptionist note per inbound callback (04-07a, review IND L4): a reprocessed callback finds the note it
 * already wrote by `metadata.inbound_key` and writes no second one. The callback key is claimed by one instance at a
 * time (`inbound_webhook_begin`), so the read-then-insert cannot race itself. A failure throws (processed again).
 */
async function noteOnce(supabase: SystemDb, key: string, note: FrontDeskNote) {
  const { data: existing, error: readError } = await supabase
    .from("in_app_notifications")
    .select("id")
    .eq("tenant_id", note.tenant_id)
    .eq("event_type", note.event_type)
    .eq("metadata->>inbound_key", key)
    .limit(1);
  if (readError) throw readError;
  if ((existing ?? []).length > 0) return;
  const { error } = await supabase.from("in_app_notifications").insert({
    ...note,
    recipient_role: "receptionist",
    category: "system", // Constraint check: ('clinical', 'queue', 'billing', 'system')
    metadata: { inbound_key: key },
  });
  if (error) throw error;
}

/**
 * Branch B: two-way WhatsApp bot interactions (D-04, D-05, Finding 5): tenant-scoped message correlation,
 * button-gated slot release and conversational auto-triage. State changes are status-guarded, so a reprocessed
 * callback changes nothing twice; replies are queued, never sent here.
 */
async function handleInboundAction(
  supabase: SystemDb,
  event: Extract<Msg91WebhookEvent, { type: "inbound" }>,
  key: string
): Promise<Outcome> {
  const { from, action } = event;
  if (action === "opt_out") return applyOptOutReply(supabase, event);
  const nowIso = new Date().toISOString();
  const sys: AppointmentSystemContext = { db: supabase, reason: "messaging_webhook" };

  // 1. Resolve the appointment strictly via message correlation, from the number it was sent to (AR-L1)
  const correlated = await resolveAppointmentByReply(supabase, event);
  if (correlated === BOT_REPLY_TARGET) return "ignored";
  const matched = correlated;
  // V2-05 05-12 (ACC L-3, SUB-02): a clinic whose access level is not `full` takes no patient action: the reply is
  // answered like an unmatched one (the tenant-less "not found" reply) and no visit, note or audit row changes.
  const resolved = matched && (await clinicIsFull(supabase, matched.visit.tenant_id)) ? matched : null;

  // A retry of this very callback after its cancel succeeded (a later step failed): carry on to the acknowledgement.
  const ownCancelRetry =
    action === "cancel" &&
    resolved?.visit?.status === "cancelled" &&
    resolved.visit.metadata?.cancel_source_key === key;

  // 2. Unmatched sender, or a visit that is over (cancelled or completed): one queued "not found" reply (R-25: a
  // tenant-less job whose phone is erased when it finishes). Only an Indian mobile in E.164 gets one (T-04-16).
  if (!resolved || (["cancelled", "completed"].includes(resolved.visit.status) && !ownCancelRetry)) {
    const to = toIndianMobileE164FromInternational(from);
    if (!to) return "ignored";
    try {
      const queued = await enqueueUnmatchedReplyAsSystem(supabase, {
        to,
        templateId: "bot_not_found",
        dedupeKey: `bot:${key}:bot_not_found`,
      });
      // Only inside the number's service window, and one per number per 24 h (in the enqueue's own transaction).
      if (queued.skipped) log.info({ event: "messaging.inbound_bot_not_found.skipped", requestId: await getRequestId() });
    } catch (err) {
      log.error({ event: "messaging.inbound_bot_not_found.failed", code: errorTag(err), requestId: await getRequestId() });
      if (!isPermanentEnqueueRefusal(err)) throw err;
    }
    return "processed";
  }

  const appointment: any = resolved.visit;
  // Replies (including the reschedule link) go only to the stored number the message was sent to (AR-L1).
  const replyTo = resolved.recipientPhone;
  const patientName = appointment.patient?.full_name || "Patient";

  // 3. Action: [Confirm] Flow (D-04). Only a 'booked' visit becomes 'confirmed' (AR-L1): a late "yes" must not pull a
  // waiting or in-consultation patient out of the queue. An already confirmed visit just gets the acknowledgement.
  if (action === "confirm") {
    if (!isPatientActionable(appointment.status)) {
      return "ignored";
    }

    if (appointment.status === "booked") {
      const { data: confirmed, error: confirmError } = await supabase
        .from("visits")
        .update({
          status: "confirmed",
          metadata: {
            ...(appointment.metadata || {}),
            patient_confirmed: true,
            confirmed_at: nowIso,
            confirmed_via: "whatsapp_bot",
          },
          updated_at: nowIso,
        })
        .eq("id", appointment.id)
        .eq("status", "booked")
        .select("id");
      if (confirmError) throw confirmError;

      // Audited only by the call that changed the visit (a concurrent or repeated confirm changes nothing).
      if ((confirmed ?? []).length > 0) {
        const { error: auditError } = await supabase.from("audit_logs").insert({
          tenant_id: appointment.tenant_id,
          actor_id: null,
          actor_role: "patient",
          action: "appointment_confirmed_whatsapp",
          entity_type: "visits",
          entity_id: appointment.id,
          occurred_at: nowIso,
          metadata: { appointment_id: appointment.id },
        });
        if (auditError) log.warn({ event: "messaging.inbound_confirm_audit.failed", code: errorTag(auditError) });
      }
    }

    await queueReply(supabase, key, appointment, replyTo, "appointment_confirmed_ack", {
      patient_name: patientName,
      message: BOT_REPLY_COPY.appointment_confirmed_ack,
    });
    return "processed";
  }

  // 4. Action: [Cancel] Flow with Immediate Calendar Slot Release (D-04, Finding 5)
  // Strictly restricted to action === "cancel" (which requires explicit button click btn_cancel)
  // AR2-L4: only a booked or confirmed visit (checked again in the UPDATE filter); a late "cancel" for a patient who is
  // already waiting or with the doctor changes nothing.
  if (action === "cancel") {
    if (!ownCancelRetry) {
      if (!isPatientActionable(appointment.status)) {
        return "ignored";
      }
      try {
        await cancelAppointment(sys, {
          appointmentId: appointment.id,
          reason: "patient_whatsapp_bot",
          isClinicInitiated: false,
          onlyFromStatuses: PATIENT_ACTIONABLE_STATUSES,
          sourceKey: key,
        });
      } catch (err) {
        // A visit that moved on is a business no-op; any other failure is retried by the provider (M-INBOUND).
        if (err instanceof AppointmentNotCancellableError) return "ignored";
        throw err;
      }
      await auditCancel(supabase, appointment, nowIso);
    }

    await queueReply(supabase, key, appointment, replyTo, "appointment_cancelled_ack", {
      patient_name: patientName,
      message: BOT_REPLY_COPY.appointment_cancelled_ack,
    });
    return "processed";
  }

  return handleRescheduleOrTriage(supabase, sys, event, key, appointment, replyTo, patientName);
}

/** Audited only by the call that cancelled the visit (a retry of the same callback does not audit again). */
async function auditCancel(supabase: SystemDb, appointment: { id: string; tenant_id: string }, nowIso: string) {
  const { error: auditError } = await supabase.from("audit_logs").insert({
    tenant_id: appointment.tenant_id,
    actor_id: null,
    actor_role: "patient",
    action: "appointment_cancelled_whatsapp",
    entity_type: "visits",
    entity_id: appointment.id,
    occurred_at: nowIso,
    metadata: { appointment_id: appointment.id },
  });
  if (auditError) log.warn({ event: "messaging.inbound_cancel_audit.failed", code: errorTag(auditError) });
}

/** The fields of the correlated visit the reschedule and triage branches read. */
interface ReplyVisit {
  id: string;
  tenant_id: string;
  patient_id: string;
  status: string;
  patient?: { full_name?: string | null } | null;
}

async function handleRescheduleOrTriage(
  supabase: SystemDb,
  sys: AppointmentSystemContext,
  event: Extract<Msg91WebhookEvent, { type: "inbound" }>,
  key: string,
  appointment: ReplyVisit,
  replyTo: string,
  patientName: string
): Promise<Outcome> {
  const { from, body, action } = event;

  // 5. Action: [Reschedule] Flow (D-04)
  if (action === "reschedule") {
    // Only a booked or confirmed visit gets a link (AR2-L4; create_reschedule_token and consume_reschedule_token refuse
    // the others too, 000023); the front desk is still alerted.
    // 04-07d (re-verification L-C): only the token RPC's business refusal means "no link"; any other failure (a
    // transient DB error) throws, so the callback is answered 500 and the provider's retry sends the link.
    let rescheduleUrl: string | null = null;
    if (isPatientActionable(appointment.status)) {
      try {
        rescheduleUrl = await generateRescheduleToken(sys, appointment.id);
      } catch (err) {
        if (!(err instanceof RescheduleNotActionableError)) throw err;
        rescheduleUrl = null;
      }
    }

    // Front-desk alert (one per callback, 04-07a)
    await noteOnce(supabase, key, {
      tenant_id: appointment.tenant_id,
      event_type: "reschedule_requested",
      title: "Appointment Reschedule Requested",
      message: `Patient ${appointment.patient?.full_name || from} requested to reschedule via WhatsApp.`,
      link_url: `/schedule`,
    });

    if (rescheduleUrl) {
      await queueReply(supabase, key, appointment, replyTo, "appointment_reschedule_link", {
        patient_name: patientName,
        message: `${BOT_RESCHEDULE_LINK_PREFIX} ${rescheduleUrl}`,
      });
    }
    return "processed";
  }

  // 6. Action: Unhandled / Conversational Auto-Triage (D-05, Event #18); one note per callback (04-07a)
  await noteOnce(supabase, key, {
    tenant_id: appointment.tenant_id,
    event_type: "inbound_whatsapp_reply",
    title: `Inbound WhatsApp: ${appointment.patient?.full_name || from}`,
    message: `Patient message: "${body}"`,
    link_url: `/patients/${appointment.patient_id}`,
  });

  await queueReply(supabase, key, appointment, replyTo, "conversational_triage", {
    message: BOT_REPLY_COPY.conversational_triage,
  });
  return "processed";
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ provider: string }> }
) {
  const { provider } = await context.params;
  if (provider !== ACCEPTED_PROVIDER) return notFound();
  return handleMsg91Webhook(req);
}

// Every other method is not part of the webhook contract (the GET simulator is deleted, D5).
export async function GET() {
  return notFound();
}
export const PUT = GET;
export const PATCH = GET;
export const DELETE = GET;
export const OPTIONS = GET;
