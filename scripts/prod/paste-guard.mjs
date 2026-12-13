/**
 * Paste guard for the production verify scripts (V2-15 15-02/15-03; scripts/prod/verify-webhook-delivery.mjs,
 * scripts/prod/verify-email.mjs).
 *
 * Those scripts read only what the PO pastes from a production screen or SQL editor (ids, flags, counts, timestamps).
 * Before any parsing, every piece of input (file text and argument values) goes through {@link refuseSecretShaped}: a
 * value shaped like a secret, a credential or personal data refuses the WHOLE input with a fixed reason code. The value
 * itself is never echoed, logged or kept (the error message is the code only), so a wrong paste cannot end up in a
 * terminal log, a CI summary or a chat.
 *
 * The rules lean to refusing: a long opaque token that is in fact harmless is refused too, and the PO pastes again
 * without it. Each rule's reason code is stable (tests and runbooks name them).
 */

/** Ordered: the first match decides the reason code. */
export const SECRET_RULES = Object.freeze([
  { code: "private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { code: "connection_string", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i },
  { code: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { code: "razorpay_key", re: /(?<![A-Za-z0-9])rzp_(?:live|test)_[A-Za-z0-9]{4,}/ },
  { code: "webhook_secret", re: /(?<![A-Za-z0-9])(?:v1,)?whsec_[A-Za-z0-9+/=_-]{8,}/ },
  { code: "resend_api_key", re: /(?<![A-Za-z0-9])re_[A-Za-z0-9_]{8,}/ },
  { code: "supabase_key", re: /(?<![A-Za-z0-9])(?:sb_secret_|sb_publishable_|sbp_)[A-Za-z0-9_-]{8,}/ },
  { code: "aws_access_key", re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/ },
  { code: "secret_assignment", re: /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|AUTH_?KEY)[A-Za-z0-9_]*\s*[=:]\s*\S/i },
  { code: "long_hex_secret", re: /(?<![0-9A-Fa-f])[0-9A-Fa-f]{32,}(?![0-9A-Fa-f])/ },
  // 40+ token characters with at least one letter and one digit (a run of table-border dashes is not a secret).
  {
    code: "long_base64_secret",
    re: /(?<![A-Za-z0-9+/_-])(?=[A-Za-z0-9+/_-]*[0-9])(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_-])/,
  },
  { code: "email_address", re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/ },
  { code: "phone_number", re: /(?<![0-9])(?:\+?91[ -]?)?[6-9][0-9]{9}(?![0-9])/ },
]);

/** The reason code of the first rule `text` matches, or null when it looks safe. Never returns any part of `text`. */
export function secretShape(text) {
  if (typeof text !== "string") return null;
  for (const rule of SECRET_RULES) if (rule.re.test(text)) return rule.code;
  return null;
}

/** An error carrying only a fixed reason code (never input text). */
export class RefusedError extends Error {
  constructor(code) {
    super(code);
    this.name = "RefusedError";
  }
}

/** Throws `RefusedError(<code>)` when any of `texts` is secret-shaped; otherwise returns nothing. */
export function refuseSecretShaped(...texts) {
  for (const text of texts) {
    const code = secretShape(text);
    if (code) throw new RefusedError(`secret_shaped_input:${code}`);
  }
}

/** The CLI tail shared by the verify scripts: a fixed code on stderr, exit 2, never input text. */
export function refusalLine(script, err) {
  const msg = err instanceof Error ? err.message : "";
  const code = /^[a-z_]+(?::[a-z_]+)?$/.test(msg) ? msg : "refused";
  return `${script} refused: ${code}`;
}
