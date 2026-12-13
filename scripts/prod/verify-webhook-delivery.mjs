#!/usr/bin/env node
/**
 * Razorpay webhook delivery check from PO-pasted rows (V2-15 15-02; docs/runbooks/razorpay-live.md section 3).
 *
 * The PO runs the SELECT printed by `--print` in the PRODUCTION SQL editor, pastes the result into a local file and runs
 * this script on it. The script never connects to anything: it reads that file only. It confirms, from the V2-13b
 * ledger `billing_internal.provider_webhook_events` (migration 000180; one row per `x-razorpay-event-id`):
 *   - at least one row was delivered (Razorpay reached `/api/webhooks/razorpay` and the event was recorded);
 *   - every row has `signature_valid = true`;
 *   - no `event_id` repeats (the ledger dedupes; a repeat means the paste mixed two queries);
 *   - optionally (`--expect-types a,b`), that each listed event type is present;
 *   - optionally (`--ready-file <path>`, a pasted `/api/ready` body), that the billing key mode is `live`.
 *
 * Accepted paste formats: the psql/SQL-editor aligned table (`|` separated, a `---+---` rule, a `(n rows)` footer), a
 * markdown table, CSV or TSV with a header row, or the SQL editor's JSON export (an array of objects). Only these
 * columns are accepted: event_id, event_type, signature_valid, received_at, processed_at, processed, attempts,
 * last_error, provider_subscription_id. A `payload` column (or any other) refuses the paste: payloads are never pasted.
 *
 * Every input (file text, argument values) passes scripts/prod/paste-guard.mjs first: a secret- or PII-shaped value
 * refuses the whole input with a fixed reason code and is never echoed. The output holds counts, event types and
 * timestamps only (no event ids, no subscription ids).
 *
 * Usage:
 *   node scripts/prod/verify-webhook-delivery.mjs --print
 *   node scripts/prod/verify-webhook-delivery.mjs <pasted-rows-file> [--expect-types subscription.authenticated,payment.authorized]
 *                                                [--ready-file <pasted-ready-body>] [--json]
 * Exit: 0 = PASS, 1 = a check failed, 2 = refused (reason code only).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RefusedError, refuseSecretShaped, refusalLine } from "./paste-guard.mjs";

export const WEBHOOK_TABLE = "billing_internal.provider_webhook_events";
export const WEBHOOK_PATH = "/api/webhooks/razorpay";
export const ALLOWED_COLUMNS = Object.freeze([
  "event_id",
  "event_type",
  "signature_valid",
  "received_at",
  "processed_at",
  "processed",
  "attempts",
  "last_error",
  "provider_subscription_id",
]);
const REQUIRED_COLUMNS = ["event_id", "event_type", "signature_valid"];
/** The shapes the 000180 CHECK constraints allow. */
const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const EVENT_TYPE_RE = /^[a-z][a-z_]*(\.[a-z][a-z_]*){1,3}$/;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_ROWS = 500;

export const VERIFY_SQL = `-- V2-15 razorpay-live.md section 3: ids, types and flags only (never the payload column).
select event_id, event_type, signature_valid, received_at, processed_at, last_error
  from ${WEBHOOK_TABLE}
 order by received_at desc
 limit 20;`;

export function printInstructions() {
  return [
    "# Webhook delivery check (production; run by the PO, nothing here connects anywhere)",
    "",
    `1. Razorpay Dashboard > Webhooks: the production webhook URL ends with \`${WEBHOOK_PATH}\`. Send a test event (or make the`,
    "   section 4 payment), then wait a minute.",
    "2. In the production Supabase SQL editor (connected as postgres), run:",
    "",
    "```sql",
    VERIFY_SQL,
    "```",
    "",
    "3. Copy the result grid (as shown, or Export > JSON/CSV) into a local file outside the repository, e.g. ~/webhook-rows.txt.",
    "4. Optionally save the body of https://<production-domain>/api/ready to ~/ready.json (curl -s https://<production-domain>/api/ready).",
    "5. Run: node scripts/prod/verify-webhook-delivery.mjs ~/webhook-rows.txt --ready-file ~/ready.json",
    "6. Paste back ONLY the summary lines it prints (counts and PASS/FAIL). Delete the local files afterwards.",
  ].join("\n");
}

function bool(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (["t", "true", "1", "yes"].includes(v)) return true;
  if (["f", "false", "0", "no"].includes(v)) return false;
  return null;
}

function splitDelimited(line, delimiter) {
  if (delimiter !== ",") return line.split(delimiter).map((c) => c.trim());
  // Minimal CSV: double-quoted cells may contain commas; "" is a quote.
  const cells = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      cells.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Parses a pasted result into row objects (column -> string). Throws RefusedError with a fixed code on any problem.
 * @param {string} text
 * @returns {Array<Record<string, string>>}
 */
export function parseRows(text) {
  if (typeof text !== "string") throw new RefusedError("input_not_text");
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) throw new RefusedError("input_too_large");
  refuseSecretShaped(text);
  const trimmed = text.trim();
  if (!trimmed) throw new RefusedError("empty_input");

  let header;
  let records;
  if (trimmed.startsWith("[")) {
    let json;
    try {
      json = JSON.parse(trimmed);
    } catch {
      throw new RefusedError("invalid_json");
    }
    if (!Array.isArray(json) || json.some((r) => !r || typeof r !== "object" || Array.isArray(r))) throw new RefusedError("invalid_json");
    header = [...new Set(json.flatMap((r) => Object.keys(r)))];
    records = json.map((r) => Object.fromEntries(header.map((k) => [k, r[k] === null || r[k] === undefined ? "" : String(r[k])])));
  } else {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^\(\d+ rows?\)$/.test(l) && !/^[-+|:\s]+$/.test(l));
    if (!lines.length) throw new RefusedError("empty_input");
    const first = lines[0];
    const delimiter = first.includes("|") ? "|" : first.includes("\t") ? "\t" : ",";
    // A markdown table wraps each row in outer pipes; the psql / SQL-editor table does not (its last cell may be empty).
    const outer = delimiter === "|" && first.startsWith("|") && first.endsWith("|");
    const cellsOf = (line) => {
      const cells = splitDelimited(line, delimiter);
      return outer ? cells.slice(1, -1) : cells;
    };
    header = cellsOf(first).map((h) => h.toLowerCase());
    records = lines.slice(1).map((line) => {
      const cells = cellsOf(line);
      if (cells.length !== header.length) throw new RefusedError("ragged_row");
      return Object.fromEntries(header.map((h, i) => [h, cells[i]]));
    });
  }

  if (header.includes("payload")) throw new RefusedError("payload_column_refused");
  for (const h of header) if (!ALLOWED_COLUMNS.includes(h)) throw new RefusedError("unknown_column");
  for (const h of REQUIRED_COLUMNS) if (!header.includes(h)) throw new RefusedError("missing_column");
  if (records.length > MAX_ROWS) throw new RefusedError("too_many_rows");
  return records;
}

/** Billing key mode from a pasted /api/ready body (`live` | `test` | `off`), or a refusal code. */
export function readyBillingMode(text) {
  refuseSecretShaped(text);
  let body;
  try {
    body = JSON.parse(String(text).trim());
  } catch {
    throw new RefusedError("ready_body_invalid");
  }
  const mode = body?.providers?.billing;
  if (!["live", "test", "off"].includes(mode)) throw new RefusedError("ready_body_invalid");
  return mode;
}

/**
 * The checks over parsed rows. Returns a summary with counts and event types only (no ids).
 * @param {Array<Record<string, string>>} rows
 * @param {{ expectTypes?: string[], readyMode?: string | null }} [options]
 */
export function checkRows(rows, { expectTypes = [], readyMode = null } = {}) {
  const problems = [];
  const types = {};
  const seen = new Set();
  let duplicates = 0;
  let invalidSignature = 0;
  let unparsed = 0;
  let processed = 0;
  let newest = null;
  for (const r of rows) {
    if (!EVENT_ID_RE.test(r.event_id ?? "") || !EVENT_TYPE_RE.test(r.event_type ?? "")) {
      unparsed++;
      continue;
    }
    if (seen.has(r.event_id)) duplicates++;
    seen.add(r.event_id);
    types[r.event_type] = (types[r.event_type] ?? 0) + 1;
    const sig = bool(r.signature_valid);
    if (sig !== true) invalidSignature++;
    if ((r.processed_at ?? "").trim() || bool(r.processed) === true) processed++;
    const at = Date.parse(r.received_at ?? "");
    if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
  }
  if (rows.length === 0) problems.push("no_rows_delivered");
  if (unparsed) problems.push("row_shape_invalid");
  if (invalidSignature) problems.push("signature_not_valid");
  if (duplicates) problems.push("duplicate_event_id");
  for (const t of expectTypes) if (!types[t]) problems.push(`missing_type:${t}`);
  if (readyMode !== null && readyMode !== "live") problems.push(`billing_mode_not_live:${readyMode}`);
  return {
    ok: problems.length === 0,
    rows: rows.length,
    signatureValid: rows.length - unparsed - invalidSignature,
    duplicates,
    processed,
    types: Object.fromEntries(Object.entries(types).sort(([a], [b]) => a.localeCompare(b))),
    newestReceivedAt: newest === null ? null : new Date(newest).toISOString(),
    billingMode: readyMode,
    problems,
  };
}

export function renderSummary(s) {
  const out = [];
  out.push(`webhook rows checked: ${s.rows}, all signature_valid: ${s.signatureValid === s.rows && s.rows > 0 ? "yes" : "no"}`);
  out.push(`duplicate event ids: ${s.duplicates}   processed: ${s.processed}/${s.rows}   newest received_at: ${s.newestReceivedAt ?? "-"}`);
  out.push(`event types: ${Object.entries(s.types).map(([t, n]) => `${t}=${n}`).join(", ") || "-"}`);
  if (s.billingMode !== null) out.push(`/api/ready billing key mode: ${s.billingMode}`);
  out.push(s.ok ? "verify-webhook-delivery: PASS" : `verify-webhook-delivery: FAIL (${s.problems.join(", ")})`);
  return out.join("\n");
}

function readInput(file) {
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
  const args = { file: null, expect: [], ready: null, json: false, print: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    refuseSecretShaped(a);
    if (a === "--print") args.print = true;
    else if (a === "--json") args.json = true;
    else if (a === "--expect-types") {
      const v = argv[++i] ?? "";
      refuseSecretShaped(v);
      args.expect = v.split(",").map((t) => t.trim()).filter(Boolean);
      if (!args.expect.length || args.expect.some((t) => !EVENT_TYPE_RE.test(t))) throw new RefusedError("bad_expect_types");
    } else if (a === "--ready-file") args.ready = argv[++i] ?? null;
    else if (a.startsWith("--")) throw new RefusedError("unknown_argument");
    else if (args.file === null) args.file = a;
    else throw new RefusedError("unknown_argument");
  }
  if (args.print) return { code: 0, text: printInstructions() };
  if (!args.file) throw new RefusedError("no_input_file");
  const rows = parseRows(readInput(args.file));
  const readyMode = args.ready ? readyBillingMode(readInput(args.ready)) : null;
  const summary = checkRows(rows, { expectTypes: args.expect, readyMode });
  return { code: summary.ok ? 0 : 1, text: args.json ? JSON.stringify(summary, null, 2) : renderSummary(summary) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { code, text } = main(process.argv.slice(2));
    process.stdout.write(text + "\n");
    process.exit(code);
  } catch (e) {
    process.stderr.write(refusalLine("verify-webhook-delivery", e) + "\n");
    process.exit(2);
  }
}
