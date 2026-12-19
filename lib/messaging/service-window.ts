/**
 * WhatsApp 24 h customer-service window (fix/msg91-webhook-loop, PO 2026-12-19; migration 000209).
 *
 * Meta allows a free-text (non-template) WhatsApp message only within 24 h of the customer's own last message. The
 * MSG91 provider sends a catalogue template (`lib/messaging/templates/whatsapp-templates.json`) as a template and
 * anything else as session free text, so every non-catalogue WhatsApp template is free text. The webhook records a
 * window only for a positively identified inbound customer message; the send jobs check it before any free-text send.
 */
import { WHATSAPP_TEMPLATES } from "./templates";

const CATALOGUE = new Set(WHATSAPP_TEMPLATES.map((t) => t.template_name));

/**
 * True when `provider` would send `templateId` on WhatsApp as session free text (not an approved template). MSG91 sends
 * only catalogue names as templates; the Twilio provider sends every WhatsApp message as a free-text body.
 */
export function isWhatsAppFreeText(templateId: string, provider?: string): boolean {
  if (provider === "twilio") return true;
  return !CATALOGUE.has(templateId);
}

type RpcDb = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> };

/**
 * Opens (or extends) the window of `from` (an Indian mobile in E.164) from the earlier of now and `sentAt` (the
 * provider's own message time, when it is a valid date). Throws on a database error.
 */
export async function recordWhatsAppInbound(db: unknown, from: string, sentAt?: string): Promise<void> {
  const ms = sentAt ? Date.parse(sentAt) : Number.NaN;
  const { error } = await (db as RpcDb).rpc("whatsapp_service_window_record", {
    p_from: from,
    p_at: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
  });
  if (error) throw error;
}

/** True when `to` sent a real inbound WhatsApp message in the last 24 h. Throws on a database error. */
export async function whatsAppServiceWindowOpen(db: unknown, to: string): Promise<boolean> {
  const { data, error } = await (db as RpcDb).rpc("whatsapp_service_window_open", { p_to: to });
  if (error) throw error;
  return data === true;
}

/** The machine code a free-text send outside the window is dropped with. */
export const OUTSIDE_SERVICE_WINDOW = "outside_service_window";
