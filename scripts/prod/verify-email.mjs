#!/usr/bin/env node
/**
 * Production email check from PO-pasted outputs (V2-15 15-02, decision D-1: Resend through UAT, not SES;
 * docs/runbooks/email-production.md section 4).
 *
 * The script never connects to anything and never reads a key. `--print` prints the commands the PO runs on their own
 * machine; the PO saves their outputs and passes them back here. It checks:
 *   - the Send Email hook's health, in two parts: the pasted `/api/ready` body reports `providers.email = "configured"`
 *     (the env schema only allows that with EMAIL_PROVIDER=resend and its key and hook secret set) and the readiness
 *     status is `ready`; and the HTTP status of an UNSIGNED POST to `/api/auth/send-email` is 401 (the hook route is
 *     deployed and refuses a delivery without a valid Standard Webhooks signature);
 *   - each pasted Resend message id (Resend > Emails, the delivered signup code and the reset code) is a message-id shape
 *     (a UUID), and, when `--status delivered` lines are pasted with `--resend-file`, that each id shows `delivered`.
 *
 * Every input (file text and argument values) passes scripts/prod/paste-guard.mjs first: a Resend API key (`re_...`), a
 * hook secret (`whsec_...`), a JWT, an address, a phone number or any long opaque token refuses the whole input with a
 * fixed reason code, never echoed. The output holds states, counts and the message ids (ids are what the runbook's
 * verify block asks for; they are not secrets).
 *
 * Usage:
 *   node scripts/prod/verify-email.mjs --print [--domain app.example.in]
 *   node scripts/prod/verify-email.mjs --ready-file <ready.json> --hook-status <code> --message-id <uuid> [--message-id <uuid>]
 *                                      [--resend-file <pasted Resend Emails rows>] [--json]
 * Exit: 0 = PASS, 1 = a check failed, 2 = refused (reason code only).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RefusedError, refuseSecretShaped, refusalLine } from "./paste-guard.mjs";

export const HOOK_PATH = "/api/auth/send-email";
export const READY_PATH = "/api/ready";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_INPUT_BYTES = 64 * 1024;
/** Resend's delivery states (Emails list). Only `delivered` passes. */
const RESEND_STATES = ["delivered", "sent", "queued", "scheduled", "bounced", "complained", "delivery_delayed", "failed", "canceled", "suppressed"];

export function printInstructions(domain = "<production-domain>") {
  const origin = `https://${domain}`;
  return [
    "# Production email check (Resend; run by the PO, nothing here connects anywhere)",
    "",
    "Run on your own machine; save each output to a local file outside the repository:",
    "",
    "```sh",
    `curl -s ${origin}${READY_PATH} > ~/ready.json`,
    `curl -s -o /dev/null -w '%{http_code}\\n' -X POST -H 'content-type: application/json' -d '{}' ${origin}${HOOK_PATH}`,
    "```",
    "",
    "The second command must print 401 (the hook refuses an unsigned delivery). Then sign up a throwaway test clinic owner",
    "with an address you control, and trigger one password reset. In Resend > Emails, open each message and copy its id",
    "(a UUID, not the address). Optionally copy the two rows of the Emails list (id and status columns only) to",
    "~/resend-rows.txt as `<id> <status>` lines.",
    "",
    "```sh",
    "node scripts/prod/verify-email.mjs --ready-file ~/ready.json --hook-status <code> \\",
    "  --message-id <signup message id> --message-id <reset message id> --resend-file ~/resend-rows.txt",
    "```",
    "",
    "Paste back only the summary lines it prints. Never paste the API key, the hook secret, an address or a message body.",
  ].join("\n");
}

/** `providers.email` and `status` from a pasted /api/ready body. */
export function parseReady(text) {
  if (Buffer.byteLength(String(text), "utf8") > MAX_INPUT_BYTES) throw new RefusedError("input_too_large");
  refuseSecretShaped(text);
  let body;
  try {
    body = JSON.parse(String(text).trim());
  } catch {
    throw new RefusedError("ready_body_invalid");
  }
  const email = body?.providers?.email;
  const status = body?.status;
  if (!["configured", "disabled"].includes(email) || !["ready", "not_ready"].includes(status)) throw new RefusedError("ready_body_invalid");
  return { email, status };
}

/** `<uuid> <state>` lines (any whitespace, comma or `|` between; a header line is skipped) -> Map(id -> state). */
export function parseResendRows(text) {
  if (Buffer.byteLength(String(text), "utf8") > MAX_INPUT_BYTES) throw new RefusedError("input_too_large");
  refuseSecretShaped(text);
  const states = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^[-+|:\s]+$/.test(line)) continue;
    const cells = line.split(/[\s,|]+/).filter(Boolean);
    if (cells.length === 2 && /^id$/i.test(cells[0]) && /^(status|last_event|state)$/i.test(cells[1])) continue;
    if (cells.length !== 2 || !UUID_RE.test(cells[0])) throw new RefusedError("resend_row_shape");
    const state = cells[1].toLowerCase();
    if (!RESEND_STATES.includes(state)) throw new RefusedError("resend_state_unknown");
    states.set(cells[0].toLowerCase(), state);
  }
  if (!states.size) throw new RefusedError("empty_input");
  return states;
}

/**
 * @param {{ ready?: { email: string, status: string } | null, hookStatus?: number | null, messageIds?: string[],
 *           resendStates?: Map<string, string> | null }} input
 */
export function checkEmail({ ready = null, hookStatus = null, messageIds = [], resendStates = null }) {
  const problems = [];
  if (ready === null) problems.push("ready_body_missing");
  else {
    if (ready.email !== "configured") problems.push("email_provider_not_configured");
    if (ready.status !== "ready") problems.push("app_not_ready");
  }
  if (hookStatus === null) problems.push("hook_status_missing");
  else if (hookStatus !== 401) problems.push(hookStatus === 404 ? "hook_route_missing" : `hook_status_unexpected:${hookStatus}`);
  if (!messageIds.length) problems.push("message_id_missing");
  const delivered = [];
  if (resendStates) {
    for (const id of messageIds) {
      const state = resendStates.get(id.toLowerCase());
      if (state === "delivered") delivered.push(id);
      else problems.push(state ? `message_not_delivered:${state}` : "message_id_not_in_resend_rows");
    }
  }
  return {
    ok: problems.length === 0,
    emailProvider: ready?.email ?? null,
    readiness: ready?.status ?? null,
    hookStatus,
    messageIds,
    delivered: resendStates ? delivered.length : null,
    problems,
  };
}

export function renderSummary(s) {
  const out = [];
  out.push(`readiness reports email provider configured (resend): ${s.emailProvider === "configured" ? "yes" : "no"}   readiness: ${s.readiness ?? "-"}`);
  out.push(`send email hook refuses an unsigned delivery (401): ${s.hookStatus === 401 ? "yes" : "no"} (status ${s.hookStatus ?? "-"})`);
  out.push(`message ids: ${s.messageIds.join(" ") || "-"}${s.delivered === null ? "" : `   delivered: ${s.delivered}/${s.messageIds.length}`}`);
  out.push(s.ok ? "verify-email: PASS" : `verify-email: FAIL (${s.problems.join(", ")})`);
  return out.join("\n");
}

function readInput(file) {
  if (!file) throw new RefusedError("missing_argument_value");
  if (path.basename(file).startsWith(".env")) throw new RefusedError("env_files_are_never_read");
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw new RefusedError("input_file_unreadable");
  }
  if (!stat.isFile() || stat.size > MAX_INPUT_BYTES) throw new RefusedError("input_file_unreadable");
  return fs.readFileSync(file, "utf8");
}

export function main(argv) {
  const a = { print: false, json: false, domain: undefined, ready: null, hook: null, ids: [], resend: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    refuseSecretShaped(k);
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new RefusedError("missing_argument_value");
      refuseSecretShaped(v);
      return v;
    };
    if (k === "--print") a.print = true;
    else if (k === "--json") a.json = true;
    else if (k === "--domain") {
      a.domain = value().toLowerCase();
      if (!DOMAIN_RE.test(a.domain)) throw new RefusedError("bad_domain");
    } else if (k === "--ready-file") a.ready = value();
    else if (k === "--resend-file") a.resend = value();
    else if (k === "--hook-status") {
      const v = value();
      if (!/^[1-5][0-9]{2}$/.test(v)) throw new RefusedError("bad_hook_status");
      a.hook = Number(v);
    } else if (k === "--message-id") {
      const v = value();
      if (!UUID_RE.test(v)) throw new RefusedError("message_id_shape");
      a.ids.push(v.toLowerCase());
    } else throw new RefusedError("unknown_argument");
  }
  if (a.print) return { code: 0, text: printInstructions(a.domain) };
  const summary = checkEmail({
    ready: a.ready ? parseReady(readInput(a.ready)) : null,
    hookStatus: a.hook,
    messageIds: a.ids,
    resendStates: a.resend ? parseResendRows(readInput(a.resend)) : null,
  });
  return { code: summary.ok ? 0 : 1, text: a.json ? JSON.stringify(summary, null, 2) : renderSummary(summary) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { code, text } = main(process.argv.slice(2));
    process.stdout.write(text + "\n");
    process.exit(code);
  } catch (e) {
    process.stderr.write(refusalLine("verify-email", e) + "\n");
    process.exit(2);
  }
}
