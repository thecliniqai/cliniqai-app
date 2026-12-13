import { z } from "zod";

/**
 * The /help support contact and UAT feedback link (V2-15 15-06, D-10), from `public.help_support()` (000206). The database already
 * refuses anything but a well-formed e-mail, an E.164 phone and a `mailto:` or `https://` feedback link; this parser checks the
 * same again before any value becomes an `href` (defence in depth: a value that does not pass is shown as "not set", never linked).
 */
export interface SupportLinks {
  email: { text: string; href: string } | null;
  phone: { text: string; href: string } | null;
  feedback: { href: string; external: boolean; label: string } | null;
}

const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const PHONE = /^\+[1-9][0-9]{7,14}$/;
const MAILTO = /^mailto:[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(\?[A-Za-z0-9._~%&=+-]*)?$/;
const HTTPS = /^https:\/\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(\/[A-Za-z0-9._~%/?&=+#:-]*)?$/;

const helpSupportSchema = z
  .object({
    support_email: z.string().nullable(),
    support_phone: z.string().nullable(),
    uat_feedback_url: z.string().nullable(),
  })
  .strict();

export const NO_SUPPORT: SupportLinks = { email: null, phone: null, feedback: null };

/** The links for an RPC answer; NULL (not an active member) or any unexpected shape gives "not set" for every field. */
export function supportLinks(raw: unknown): SupportLinks {
  const parsed = helpSupportSchema.safeParse(raw);
  if (!parsed.success) return NO_SUPPORT;
  const { support_email: email, support_phone: phone, uat_feedback_url: url } = parsed.data;
  let feedback: SupportLinks["feedback"] = null;
  if (url && url.length <= 500 && MAILTO.test(url)) feedback = { href: url, external: false, label: "Send feedback by e-mail" };
  else if (url && url.length <= 500 && HTTPS.test(url)) {
    const whatsapp = /^https:\/\/(wa\.me|api\.whatsapp\.com)\//.test(url);
    feedback = { href: url, external: true, label: whatsapp ? "Send feedback on WhatsApp" : "Open the feedback form" };
  }
  return {
    email: email && email.length <= 254 && EMAIL.test(email) ? { text: email, href: `mailto:${email}` } : null,
    phone: phone && PHONE.test(phone) ? { text: formatPhone(phone), href: `tel:${phone}` } : null,
    feedback,
  };
}

/** +91 and ten digits read as "+91 98765 43210"; any other number is shown as stored. */
function formatPhone(e164: string): string {
  const m = /^\+91(\d{5})(\d{5})$/.exec(e164);
  return m ? `+91 ${m[1]} ${m[2]}` : e164;
}
