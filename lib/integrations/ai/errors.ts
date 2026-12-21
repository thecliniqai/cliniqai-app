/**
 * The AI gateway's closed failure codes and their fixed copy (12B-PLAN D-8; AI_STRATEGY §4.6 "Failure mode", §8 AI-P2 "6 failure states").
 * Pure: no server import, so the scribe panel shows the same text the action returns. No message carries clinical text, an id or a provider's
 * own error text.
 */

export const AI_FAILURE_CODES = [
  "not_entitled",
  "not_opted_in",
  "patient_objected",
  "over_quota",
  "rate_limited",
  "killed",
  "unavailable",
  "offline",
  "could_not_draft",
  "pii_blocked",
  "record_signed",
  "forbidden",
  "locked",
] as const;

export type AiFailureCode = (typeof AI_FAILURE_CODES)[number];

/** Who is looking: the opt-in message differs for the owner (D-8). */
export type AiViewerRole = "owner" | "other";

const MESSAGES: Record<Exclude<AiFailureCode, "not_opted_in">, string> = {
  not_entitled: "AI drafting is not available for this clinic.",
  patient_objected: "This patient has asked that AI is not used on their records. Type the notes as usual.",
  over_quota: "This clinic has used all its AI drafts for this period. Your notes are unchanged.",
  rate_limited: "Too many drafts in a short time. Wait a minute and try again. Your notes are unchanged.",
  killed: "AI drafting is switched off right now. Your notes are unchanged.",
  unavailable: "AI drafting is unavailable right now. Your notes are unchanged.",
  offline: "You are offline. AI drafting needs a connection. Your notes are unchanged.",
  could_not_draft: "Could not draft, your notes are unchanged.",
  pii_blocked: "Remove phone numbers, ID numbers and other identifiers from the shorthand, then try again. Your notes are unchanged.",
  record_signed: "This consultation is signed. AI drafting is not available on a signed record.",
  forbidden: "You do not have permission to use AI drafting.",
  locked: "This clinic's subscription is locked. AI drafting is not available.",
};

/** The fixed text of a failure, for the viewer's role. */
export function aiFailureMessage(code: AiFailureCode, viewer: AiViewerRole = "other"): string {
  if (code === "not_opted_in") {
    return viewer === "owner"
      ? "AI drafting is off for this clinic. Turn it on in Settings, AI (Preview)."
      : "AI drafting is off for this clinic. Ask the clinic owner to turn it on.";
  }
  return MESSAGES[code];
}

/** A refusal or failure inside the gateway. `code` is the only thing that leaves it. */
export class AiGatewayError extends Error {
  constructor(public readonly code: AiFailureCode) {
    super(`AI gateway: ${code}`);
    this.name = "AiGatewayError";
  }
}

/** The database gate's codes (private.ai_gate, 000091/000092) as gateway failures. */
export function gateCodeToFailure(code: string | null | undefined): AiFailureCode | null {
  switch (code) {
    case "ok":
      return null;
    case "killed":
      return "killed";
    case "not_entitled":
      return "not_entitled";
    case "not_opted_in":
      return "not_opted_in";
    case "patient_objected":
      return "patient_objected";
    case "over_quota":
      return "over_quota";
    case "locked":
      return "locked";
    case "forbidden":
      return "forbidden";
    default:
      return "unavailable";
  }
}

/** The raised reason of `ai_reserve` (AI_<CODE>) as a gateway failure. */
export function reserveReasonToFailure(reason: string | undefined): AiFailureCode {
  const code = reason?.startsWith("AI_") ? reason.slice(3).toLowerCase() : undefined;
  return gateCodeToFailure(code) ?? "unavailable";
}
