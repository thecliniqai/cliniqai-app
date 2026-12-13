/**
 * V2-15 15-02 (D-1: Resend, not SES): `scripts/prod/verify-email.mjs` with sample pasted outputs (synthetic ids only).
 * No network: the script reads the PO's saved files and argument values only.
 *
 * - A ready body with `providers.email = "configured"` and status `ready`, an unsigned-POST status of 401 from the Send
 *   Email hook route and UUID message ids pass (exit 0); pasted Resend rows prove each id `delivered`.
 * - Email disabled, not ready, a 404 (route missing) or a 200 (unsigned delivery accepted) from the hook, an id missing
 *   from the Resend rows or one that bounced fail (exit 1).
 * - A Resend API key, a hook secret or an address anywhere in the input refuses the whole input with a fixed code
 *   (exit 2) and is never echoed; a non-UUID message id and a bad domain refuse too.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkEmail, parseReady, parseResendRows, printInstructions } from "@/scripts/prod/verify-email.mjs";
import { ROOT } from "../ci/run-checker";

const SCRIPT = path.join(ROOT, "scripts/prod/verify-email.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-email-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SIGNUP_ID = "4f9d2c1e-8a7b-4c3d-9e0f-1a2b3c4d5e6f";
const RESET_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const FAKE_RESEND_KEY = ["re", "FakeResendKey000001"].join("_");
const FAKE_HOOK_SECRET = ["v1,whsec", "ZmFrZS1ob29rLXNlY3JldC0wMDAw"].join("_");

const readyBody = (email: string, status = "ready") =>
  JSON.stringify({
    status,
    checks: { database: "ok", schema: "current" },
    providers: { ai: "killed", messaging: "configured", email, billing: "live" },
    correlationId: "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e",
    timestamp: "2026-12-13T05:00:00.000Z",
  });

function file(name: string, text: string): string {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, text);
  return p;
}

function cli(args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 30_000, env: { PATH: "/nonexistent" } as unknown as NodeJS.ProcessEnv });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("parsers", () => {
  it("reads email state and readiness from a pasted /api/ready body", () => {
    expect(parseReady(readyBody("configured"))).toEqual({ email: "configured", status: "ready" });
    expect(() => parseReady("not json")).toThrow("ready_body_invalid");
    expect(() => parseReady(JSON.stringify({ providers: { email: "resend" }, status: "ready" }))).toThrow("ready_body_invalid");
  });

  it("reads `<id> <status>` Resend rows (with a header, pipes or commas) and refuses anything else", () => {
    const rows = parseResendRows(`id | status\n${SIGNUP_ID} | delivered\n${RESET_ID}, bounced\n`);
    expect([...rows.entries()]).toEqual([
      [SIGNUP_ID, "delivered"],
      [RESET_ID, "bounced"],
    ]);
    expect(() => parseResendRows(`${SIGNUP_ID} delivered extra`)).toThrow("resend_row_shape");
    expect(() => parseResendRows(`${SIGNUP_ID} opened_by_someone`)).toThrow("resend_state_unknown");
  });
});

describe("checkEmail", () => {
  const ok = { ready: { email: "configured", status: "ready" }, hookStatus: 401, messageIds: [SIGNUP_ID, RESET_ID] };

  it("passes the healthy case, and counts delivered ids from the Resend rows", () => {
    expect(checkEmail(ok)).toMatchObject({ ok: true, problems: [], delivered: null });
    const states = new Map([
      [SIGNUP_ID, "delivered"],
      [RESET_ID, "delivered"],
    ]);
    expect(checkEmail({ ...ok, resendStates: states })).toMatchObject({ ok: true, delivered: 2 });
  });

  it.each([
    ["email disabled", { ready: { email: "disabled", status: "ready" } }, "email_provider_not_configured"],
    ["not ready", { ready: { email: "configured", status: "not_ready" } }, "app_not_ready"],
    ["the hook route missing", { hookStatus: 404 }, "hook_route_missing"],
    ["an unsigned delivery accepted", { hookStatus: 200 }, "hook_status_unexpected:200"],
    ["no hook status", { hookStatus: null }, "hook_status_missing"],
    ["no message id", { messageIds: [] }, "message_id_missing"],
    ["a bounced message", { resendStates: new Map([[SIGNUP_ID, "bounced"], [RESET_ID, "delivered"]]) }, "message_not_delivered:bounced"],
    ["an id not in the rows", { resendStates: new Map([[SIGNUP_ID, "delivered"]]) }, "message_id_not_in_resend_rows"],
  ])("fails with %s", (_label, change, problem) => {
    expect(checkEmail({ ...ok, ...change } as Parameters<typeof checkEmail>[0]).problems).toContain(problem);
  });
});

describe("CLI", () => {
  it("exit 0 and the verify-block lines for the healthy case", () => {
    const r = cli([
      "--ready-file", file("ready.json", readyBody("configured")),
      "--hook-status", "401",
      "--message-id", SIGNUP_ID,
      "--message-id", RESET_ID,
      "--resend-file", file("rows.txt", `${SIGNUP_ID} delivered\n${RESET_ID} delivered\n`),
    ]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("readiness reports email provider configured (resend): yes");
    expect(r.stdout).toContain("send email hook refuses an unsigned delivery (401): yes");
    expect(r.stdout).toContain(`message ids: ${SIGNUP_ID} ${RESET_ID}   delivered: 2/2`);
    expect(r.stdout).toContain("verify-email: PASS");
  });

  it("exit 1 when email is not configured", () => {
    const r = cli(["--ready-file", file("ready-off.json", readyBody("disabled")), "--hook-status", "401", "--message-id", SIGNUP_ID]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("verify-email: FAIL (email_provider_not_configured)");
  });

  it("--print gives the curl commands for the domain and connects to nothing", () => {
    const r = cli(["--print", "--domain", "app.example.test"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(printInstructions("app.example.test") + "\n");
    expect(r.stdout).toContain("curl -s https://app.example.test/api/ready");
    expect(r.stdout).toContain("https://app.example.test/api/auth/send-email");
  });

  it.each([
    ["a fake Resend API key in the ready body", () => ["--ready-file", file("k.json", readyBody("configured").replace("killed", FAKE_RESEND_KEY))], "secret_shaped_input:resend_api_key", FAKE_RESEND_KEY],
    ["a fake hook secret as a message id", () => ["--message-id", FAKE_HOOK_SECRET], "secret_shaped_input:webhook_secret", FAKE_HOOK_SECRET],
    ["an address in the Resend rows", () => ["--message-id", SIGNUP_ID, "--resend-file", file("a.txt", `${SIGNUP_ID} delivered\ntester@example.test delivered`)], "secret_shaped_input:email_address", "tester@example.test"],
    ["a message id that is not a UUID", () => ["--message-id", "msg-1234"], "message_id_shape", "msg-1234"],
    ["a bad domain", () => ["--print", "--domain", "https://x"], "bad_domain", "https://x"],
  ])("refuses %s (exit 2, fixed code, never echoed)", (_label, args, code, value) => {
    const r = cli(args());
    expect(r.status).toBe(2);
    expect(r.stderr).toBe(`verify-email refused: ${code}\n`);
    expect(r.stdout + r.stderr).not.toContain(value);
  });
});
