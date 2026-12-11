/**
 * scripts/drift/cli-diff-error.mjs (CLQ batch 3, CI run 48769347442): a failed `supabase db diff --output-format json` names the
 * CLI's error, which the CLI writes to STDOUT as JSON (stderr holds only "Creating shadow database..."); the shadow port is read from
 * supabase/config.toml and a held port is waited for (bounded) and then named. The JSON shape below is the CLI 2.120.0 output
 * recorded on the lane with the shadow port held by a listener (synthetic ids).
 */
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cliDiffError, portIsFree, shadowPort, waitForShadowPort } from "@/scripts/drift/cli-diff-error.mjs";

const RECORDED_STDOUT =
  '{"_tag":"Error","error":{"code":"ShadowDbError","message":"failed to start docker container \\"\\": Error response from daemon: failed to bind host port 0.0.0.0:54320/tcp: address already in use"}}\n';
const RECORDED_STDERR = "WARN: config section [inbucket] is deprecated.\nCreating shadow database...\n";

describe("cliDiffError", () => {
  it("names the CLI's JSON error from stdout, then the stderr lines", () => {
    const text: string = cliDiffError(RECORDED_STDOUT, RECORDED_STDERR);
    expect(text.split("\n")[0]).toBe(
      'ShadowDbError: failed to start docker container "": Error response from daemon: failed to bind host port 0.0.0.0:54320/tcp: address already in use',
    );
    expect(text).toContain("stderr: WARN: config section [inbucket] is deprecated.\nCreating shadow database...");
  });

  it("keeps a non-JSON stdout as is and says when the CLI printed nothing", () => {
    expect(cliDiffError("plain failure text", "")).toBe("stdout: plain failure text");
    expect(cliDiffError("", "")).toBe("(the CLI printed nothing)");
    expect(cliDiffError(undefined, "only stderr")).toBe("stderr: only stderr");
  });
});

describe("shadowPort", () => {
  const write = (toml: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shadow-port-"));
    fs.mkdirSync(path.join(dir, "supabase"));
    fs.writeFileSync(path.join(dir, "supabase/config.toml"), toml);
    return dir;
  };
  it("reads [db] shadow_port, and only from [db]", () => {
    expect(shadowPort(write('project_id = "x"\n[db]\nport = 54822\nshadow_port = 54820\n[auth]\nshadow_port = 1\n'))).toBe(54820);
    expect(shadowPort(write('[api]\nport = 54321\n[db]\nport = 54322\n[auth]\nenabled = true\n'))).toBe(54320);
    expect(shadowPort(write("[db]\nshadow_port = 55220\n"))).toBe(55220);
  });
});

describe("waitForShadowPort", () => {
  it("returns null once the port is free (after waiting)", () => {
    let calls = 0;
    const slept: number[] = [];
    const r = waitForShadowPort(54320, { free: () => ++calls >= 3, sleep: (ms: number) => slept.push(ms), stepMs: 100, timeoutMs: 10_000 });
    expect(r).toBeNull();
    expect(slept).toEqual([100, 100]);
  });

  it("names the port and the container that holds it when it stays in use", () => {
    const r = waitForShadowPort(54320, { free: () => false, sleep: () => {}, timeoutMs: 0, holders: () => ["synthetic_shadow"] });
    expect(r).toBe(
      "the shadow database port 54320 ([db] shadow_port) is still in use after 0 s (published by: synthetic_shadow); `supabase db diff` cannot start its shadow database",
    );
  });

  it("portIsFree sees a real listener", async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen({ port: 0, host: "0.0.0.0" }, () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    expect(portIsFree(port)).toBe(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(portIsFree(port)).toBe(true);
  });
});
