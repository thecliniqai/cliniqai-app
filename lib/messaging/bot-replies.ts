/**
 * The fixed copy of the WhatsApp bot's own automatic replies (the inbound webhook's acknowledgements and the
 * unmatched-sender reply). One place, so the webhook can recognise its own text coming back (loop breaker,
 * fix/msg91-webhook-loop): a callback whose text is one of these is our outbound message echoed, never a patient.
 */
export const BOT_REPLY_COPY = {
  bot_not_found:
    "We could not find an upcoming scheduled appointment for this phone number. For assistance, please call the clinic directly.",
  appointment_confirmed_ack: "Thank you! Your appointment has been confirmed. We look forward to seeing you.",
  appointment_cancelled_ack:
    "Your appointment has been cancelled. If you would like to book again in the future, please contact us.",
  conversational_triage:
    "Thank you for contacting us. We have received your message and our reception desk will assist you shortly. For urgent care, please call the clinic directly.",
} as const;

/** The reschedule-link reply ends with a per-visit URL, so it is matched by this fixed opening. */
export const BOT_RESCHEDULE_LINK_PREFIX = "To pick a new appointment time that works best for you, please tap this link:";

function normalise(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

const FIXED = new Set(Object.values(BOT_REPLY_COPY).map(normalise));
const RESCHEDULE_PREFIX = normalise(BOT_RESCHEDULE_LINK_PREFIX);

/** True when `text` is one of the bot's own automatic replies (whitespace and case ignored). */
export function isOwnBotReplyText(text: string): boolean {
  const t = normalise(text);
  if (!t) return false;
  return FIXED.has(t) || t.startsWith(RESCHEDULE_PREFIX);
}
