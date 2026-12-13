/**
 * V2-15 15-02: `scripts/prod/verify-webhook-delivery.mjs` and the shared paste guard (`scripts/prod/paste-guard.mjs`),
 * with sample pasted outputs (synthetic ids only). No database, no network: the script reads the pasted file only.
 *
 * - The SQL editor / psql aligned table, a markdown table, CSV and the JSON export all parse to the same rows; a clean
 *   paste passes (exit 0) and the summary carries counts and event types, never event or subscription ids.
 * - A row with `signature_valid = false`, a repeated event id, a header with no rows, or a missing expected type fails
 *   (exit 1); a `/api/ready` body whose billing key mode is not `live` fails.
 * - A `payload` column, an unknown column, a ragged row, a `.env*` file refuse (exit 2).
 * - Secret- or PII-shaped input anywhere (a cell, an argument) refuses the WHOLE input with a fixed reason code
 *   (exit 2), and neither stdout nor stderr ever contains the value. Every guard rule has a sample; harmless pastes
 *   (UUIDs, timestamps, table borders) are not refused.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SECRET_RULES, secretShape } from "@/scripts/prod/paste-guard.mjs";
import { checkRows, parseRows, VERIFY_SQL, WEBHOOK_TABLE } from "@/scripts/prod/verify-webhook-delivery.mjs";
import { ROOT } from "../ci/run-checker";

const SCRIPT = path.join(ROOT, "scripts/prod/verify-webhook-delivery.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-webhook-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function file(name: string, text: string): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, text);
  return p;
}

function cli(args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 30_000, env: { PATH: "/nonexistent" } as unknown as NodeJS.ProcessEnv });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Fake secret-shaped values, assembled at runtime (never a real credential; keeps scanners quiet). */
const FAKE = {
  razorpay_key: ["rzp", "live", "FakeKey0000001"].join("_"),
  resend_api_key: ["re", "FakeResendKey000001"].join("_"),
  jwt: ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJmYWtlLXVzZXIifQ", "ZmFrZS1zaWduYXR1cmUtMDAwMDAw"].join("."),
  webhook_secret: ["v1,whsec", "ZmFrZS1ob29rLXNlY3JldC0wMDAw"].join("_"),
  supabase_key: ["sb", "secret", "FakeSupabaseKey0001"].join("_"),
  aws_access_key: ["AKIA", "FAKEFAKEFAKE0000"].join(""),
  private_key: ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
  connection_string: ["postgresql://", "fake_user:", "fake-pass@", "db.example.test:5432/postgres"].join(""),
  secret_assignment: ["RAZORPAY_KEY_SECRET", "fakevalue"].join("="),
  // Built at run time (gitleaks generic-api-key flags the literal form; the values are synthetic).
  long_hex_secret: ["0123456789", "abcdef"].join("").repeat(3),
  long_base64_secret: ["QmFzZTY0RmFr", "ZVNlY3JldA0123"].join("").repeat(2),
  email_address: ["tester", "example.test"].join("@"),
  phone_number: ["98765", "43210"].join(""),
} as const;

const PSQL_PASTE = [
  "   event_id     |       event_type        | signature_valid |          received_at          |         processed_at          | last_error",
  "----------------+-------------------------+-----------------+-------------------------------+-------------------------------+------------",
  " EvtSynthetic01 | subscription.authenticated | t            | 2026-12-13 10:01:02.123+05:30 | 2026-12-13 10:01:03.001+05:30 |",
  " EvtSynthetic02 | payment.authorized      | t               | 2026-12-13 10:01:05.456+05:30 | 2026-12-13 10:01:06.002+05:30 |",
  " EvtSynthetic03 | refund.processed        | t               | 2026-12-13 10:09:00+05:30     |                               | ignored_event_type",
  "(3 rows)",
].join("\n");

describe("parseRows: the paste formats", () => {
  it("parses the aligned table, markdown, CSV and JSON to the same rows", () => {
    const fromPsql = parseRows(PSQL_PASTE);
    expect(fromPsql).toHaveLength(3);
    expect(fromPsql[0]).toMatchObject({ event_id: "EvtSynthetic01", event_type: "subscription.authenticated", signature_valid: "t" });
    const md = ["| event_id | event_type | signature_valid |", "|---|---|---|", "| EvtSynthetic01 | payment.captured | true |"].join("\n");
    expect(parseRows(md)).toEqual([{ event_id: "EvtSynthetic01", event_type: "payment.captured", signature_valid: "true" }]);
    const csv = 'event_id,event_type,signature_valid,last_error\nEvtSynthetic01,payment.captured,true,""\n';
    expect(parseRows(csv)).toEqual([{ event_id: "EvtSynthetic01", event_type: "payment.captured", signature_valid: "true", last_error: "" }]);
    const json = JSON.stringify([{ event_id: "EvtSynthetic01", event_type: "payment.captured", signature_valid: true, processed_at: null }]);
    expect(parseRows(json)).toEqual([{ event_id: "EvtSynthetic01", event_type: "payment.captured", signature_valid: "true", processed_at: "" }]);
  });

  it.each([
    ["a payload column", "event_id|event_type|signature_valid|payload\nEvt1|payment.captured|t|{}", "payload_column_refused"],
    ["an unknown column", "event_id|event_type|signature_valid|amount\nEvt1|payment.captured|t|500", "unknown_column"],
    ["a missing required column", "event_id|event_type\nEvt1|payment.captured", "missing_column"],
    ["a ragged row", "event_id|event_type|signature_valid\nEvt1|payment.captured", "ragged_row"],
    ["invalid JSON", "[{", "invalid_json"],
    ["empty input", "   \n", "empty_input"],
  ])("refuses %s", (_label, text, code) => {
    expect(() => parseRows(text)).toThrow(code);
  });

  it("the printed SQL reads the merged V2-13b ledger and never selects the payload", () => {
    expect(WEBHOOK_TABLE).toBe("billing_internal.provider_webhook_events");
    expect(VERIFY_SQL).toContain(`from ${WEBHOOK_TABLE}`);
    const selectList = VERIFY_SQL.slice(VERIFY_SQL.indexOf("select"), VERIFY_SQL.indexOf("from"));
    expect(selectList).toBe("select event_id, event_type, signature_valid, received_at, processed_at, last_error\n  ");
  });
});

describe("checkRows: the delivery checks", () => {
  it("passes a clean paste with counts and types only", () => {
    const s = checkRows(parseRows(PSQL_PASTE), { expectTypes: ["subscription.authenticated", "payment.authorized"] });
    expect(s).toMatchObject({ ok: true, rows: 3, signatureValid: 3, duplicates: 0, processed: 2, problems: [] });
    expect(s.types).toEqual({ "payment.authorized": 1, "refund.processed": 1, "subscription.authenticated": 1 });
    expect(s.newestReceivedAt).toBe("2026-12-13T04:39:00.000Z");
  });

  it.each([
    ["a false signature", PSQL_PASTE.replace("| t               | 2026-12-13 10:01:05", "| f               | 2026-12-13 10:01:05"), "signature_not_valid"],
    ["a repeated event id", PSQL_PASTE.replace("EvtSynthetic02", "EvtSynthetic01"), "duplicate_event_id"],
    ["no rows", "event_id|event_type|signature_valid\n(0 rows)", "no_rows_delivered"],
  ])("fails %s", (_label, text, problem) => {
    expect(checkRows(parseRows(text)).problems).toContain(problem);
  });

  it("fails a missing expected type and a billing key mode that is not live", () => {
    expect(checkRows(parseRows(PSQL_PASTE), { expectTypes: ["subscription.charged"] }).problems).toEqual(["missing_type:subscription.charged"]);
    expect(checkRows(parseRows(PSQL_PASTE), { readyMode: "test" }).problems).toEqual(["billing_mode_not_live:test"]);
    expect(checkRows(parseRows(PSQL_PASTE), { readyMode: "live" }).ok).toBe(true);
  });
});

describe("CLI", () => {
  it("exit 0 with a summary that names no event id; --ready-file live passes", () => {
    const rows = file("rows.txt", PSQL_PASTE);
    const ready = file("ready.json", JSON.stringify({ status: "ready", providers: { billing: "live", email: "configured" } }));
    const r = cli([rows, "--ready-file", ready, "--expect-types", "payment.authorized"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("webhook rows checked: 3, all signature_valid: yes");
    expect(r.stdout).toContain("/api/ready billing key mode: live");
    expect(r.stdout).toContain("verify-webhook-delivery: PASS");
    expect(r.stdout).not.toContain("EvtSynthetic");
  });

  it("exit 1 on a failed check", () => {
    const r = cli([file("bad.txt", PSQL_PASTE.replace("EvtSynthetic02", "EvtSynthetic01"))]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("verify-webhook-delivery: FAIL (duplicate_event_id)");
  });

  it("--print prints the SQL and the steps, connects to nothing", () => {
    const r = cli(["--print"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(VERIFY_SQL);
    expect(r.stdout).toContain("/api/webhooks/razorpay");
  });

  it.each([
    ["a fake live Razorpay key in a cell", () => [file("k.txt", PSQL_PASTE.replace("ignored_event_type", FAKE.razorpay_key))], "secret_shaped_input:razorpay_key", FAKE.razorpay_key],
    ["a fake JWT in a cell", () => [file("j.txt", PSQL_PASTE.replace("EvtSynthetic03", FAKE.jwt))], "secret_shaped_input:jwt", FAKE.jwt],
    ["a fake Resend key as an argument", () => [file("ok.txt", PSQL_PASTE), "--expect-types", FAKE.resend_api_key], "secret_shaped_input:resend_api_key", FAKE.resend_api_key],
    ["an address in the ready body", () => [file("ok2.txt", PSQL_PASTE), "--ready-file", file("r.json", `{"providers":{"billing":"live"},"x":"${FAKE.email_address}"}`)], "secret_shaped_input:email_address", FAKE.email_address],
  ])("refuses %s (exit 2, fixed code, value never echoed)", (_label, args, code, value) => {
    const r = cli(args());
    expect(r.status).toBe(2);
    expect(r.stderr).toBe(`verify-webhook-delivery refused: ${code}\n`);
    expect(r.stdout + r.stderr).not.toContain(value);
  });

  it("refuses a .env file, a missing file and an unknown flag", () => {
    expect(cli([file(".env.production", "event_id|event_type|signature_valid\n")]).stderr).toBe("verify-webhook-delivery refused: env_files_are_never_read\n");
    expect(cli([path.join(tmp, "missing.txt")]).stderr).toBe("verify-webhook-delivery refused: input_file_unreadable\n");
    expect(cli(["--connect"]).status).toBe(2);
  });
});

describe("paste guard rules", () => {
  it("every rule has a sample that it (and nothing earlier) refuses", () => {
    const codes = SECRET_RULES.map((r: { code: string }) => r.code);
    expect(Object.keys(FAKE).sort()).toEqual([...codes].sort());
    for (const [code, value] of Object.entries(FAKE)) expect(secretShape(`row | ${value} | t`), code).toBe(code);
  });

  it("does not refuse harmless pastes: UUIDs, timestamps, event types, short ids, table borders, small numbers", () => {
    for (const text of [
      "0b7c3a52-6f0e-4c11-9a43-2d8f5e1b9c70",
      "2026-12-13 10:01:02.123+05:30",
      "subscription.authenticated payment.authorized refund.processed",
      "EvtSynthetic01 sub_SyntheticSub01 plan_SyntheticPlan1",
      "-".repeat(120) + "+" + "-".repeat(60),
      "176882 paise, 1800 bp, (20 rows)",
      PSQL_PASTE,
    ]) {
      expect(secretShape(text), text.slice(0, 40)).toBeNull();
    }
  });
});
