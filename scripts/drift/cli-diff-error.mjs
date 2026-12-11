/**
 * The cause of a failed `supabase db diff ... --output-format json` (CLQ batch 3, CI run 48769347442).
 *
 * With `--output-format json` the CLI (2.120.0) writes its error to STDOUT as `{"_tag":"Error","error":{"code","message"}}`;
 * stderr holds only the progress lines ("Creating shadow database..."). A caller that printed stderr alone therefore showed no
 * cause at all (09A-NOTES "exit 1 and no message"; hosted-dump-diff in CI). This helper names the code and the message from
 * stdout, then the stderr lines, so the reason reaches the log in full.
 *
 * Also: the shadow database's host port (`[db] shadow_port`, CLI default 54320). The CLI publishes the shadow container on it;
 * when something already listens there the CLI fails with ShadowDbError "address already in use". `waitForShadowPort` waits a
 * bounded time for the port to be free (a previous diff's shadow container being removed) and otherwise names the holder, so a
 * port collision is reported as such instead of as a bare exit 1.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The text of a failed diff: the CLI's JSON error (stdout) and its stderr, trimmed. Never throws. */
export function cliDiffError(stdout, stderr) {
  const parts = [];
  const out = String(stdout ?? "").trim();
  if (out) {
    let named = false;
    for (const line of out.split("\n")) {
      try {
        const j = JSON.parse(line);
        if (j && j._tag === "Error" && j.error) {
          parts.push(`${j.error.code ?? "Error"}: ${j.error.message ?? ""}`.trim());
          named = true;
        }
      } catch {
        // not a JSON line
      }
    }
    if (!named) parts.push(`stdout: ${out}`);
  }
  const err = String(stderr ?? "").trim();
  if (err) parts.push(`stderr: ${err}`);
  return parts.join("\n") || "(the CLI printed nothing)";
}

/** `[db] shadow_port` of supabase/config.toml under `root` (CLI default 54320). */
export function shadowPort(root) {
  const toml = readFileSync(join(root, "supabase/config.toml"), "utf8");
  const db = /^\[db\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml)?.[1] ?? "";
  const port = Number(/^\s*shadow_port\s*=\s*(\d+)/m.exec(db)?.[1] ?? 54320);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 54320;
}

/** True when nothing listens on `port` (a listen on 0.0.0.0 succeeds), checked in a child process (the callers are synchronous). */
export function portIsFree(port) {
  const probe = `const s=require("node:net").createServer();s.once("error",()=>process.exit(1));s.listen({port:${Number(port)},host:"0.0.0.0",exclusive:true},()=>s.close(()=>process.exit(0)));`;
  return spawnSync(process.execPath, ["-e", probe], { encoding: "utf8" }).status === 0;
}

/** Docker containers publishing `port` (names), for the message; empty when none or Docker is unavailable. */
function containersOn(port) {
  const r = spawnSync("docker", ["ps", "--filter", `publish=${Number(port)}`, "--format", "{{.Names}}"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

/**
 * Waits up to `timeoutMs` (polling every `stepMs`) for the shadow port to be free. Returns null when it is, else the reason.
 * `sleep` and `free` are injectable for tests.
 */
export function waitForShadowPort(port, { timeoutMs = 30_000, stepMs = 500, free = portIsFree, sleep = sleepSync, holders = containersOn } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (free(port)) return null;
    if (Date.now() >= deadline) break;
    sleep(stepMs);
  }
  const by = holders(port);
  return `the shadow database port ${port} ([db] shadow_port) is still in use after ${Math.round(timeoutMs / 1000)} s${
    by.length ? ` (published by: ${by.join(", ")})` : " (not by a Docker container)"
  }; \`supabase db diff\` cannot start its shadow database`;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
