#!/usr/bin/env node
/**
 * Check out the release demo is running, before a reset (PO 2026-12-25; review of PR #111). A reset deletes the demo
 * clinics and builds them again. `main` moves with every merge while demo changes only when the PO migrates and promotes
 * it, so the newest code can need tables demo does not have yet: the clinics would be gone and not come back.
 *
 *   1. `GET <DEMO_ORIGIN>/api/health`: `release` is the 40-hex commit demo runs;
 *   2. `GET <DEMO_ORIGIN>/api/ready`: 200 with `checks.schema: "current"` (that release's newest migration is applied);
 *   3. the release is an ancestor of (or equal to) the checked-out commit of `main`: only reviewed code runs here;
 *   4. `git checkout --detach <release>`: every later step of the job runs demo's own code.
 * Anything else stops the job before a secret is read or a row is deleted. Needs a full-history checkout.
 *
 * Usage: DEMO_ORIGIN=https://demo.<domain> node scripts/demo/use-release.mjs
 * Exit 0 = the release is checked out, 1 = refused, 2 = usage.
 */
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SHA = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 20_000;
const ATTEMPTS = 3;

function originProblem(origin) {
  try {
    const u = new URL(origin);
    return u.protocol === "https:" && u.origin === origin ? null : "must be a bare https origin";
  } catch {
    return "is not set to an https origin";
  }
}

async function getJson(fetchImpl, url) {
  const res = await fetchImpl(url, { headers: { Accept: "application/json", "Cache-Control": "no-cache" }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/**
 * @param {{ origin: string | undefined, cwd?: string, fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void> }} options
 * @returns {Promise<{ exitCode: number, lines: string[] }>}
 */
export async function checkoutDemoRelease({ origin, cwd = process.cwd(), fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const refuse = (why) => ({ exitCode: 1, lines: [`use-release: REFUSED: ${why}; nothing was changed`] });
  const bad = originProblem(origin ?? "");
  if (bad) return refuse(`DEMO_ORIGIN ${bad}`);
  let health;
  let ready;
  for (let attempt = 1; ; attempt++) {
    try {
      health = await getJson(fetchImpl, `${origin}/api/health`);
      ready = await getJson(fetchImpl, `${origin}/api/ready`);
      break;
    } catch (e) {
      if (attempt === ATTEMPTS) return refuse(`demo did not answer (${e instanceof Error ? e.name : "error"})`);
      await sleep(5_000);
    }
  }
  const release = health.body?.release;
  if (health.status !== 200 || typeof release !== "string" || !SHA.test(release)) return refuse(`demo /api/health gave no release commit (HTTP ${health.status})`);
  if (ready.status !== 200 || ready.body?.checks?.schema !== "current") {
    return refuse(`demo /api/ready does not report checks.schema "current" (HTTP ${ready.status}): run task migrate and promote its build first`);
  }
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "ignore", "ignore"], timeout: 60_000 }).status === 0;
  if (!git("merge-base", "--is-ancestor", release, "HEAD")) return refuse(`the demo release ${release} is not a commit of main`);
  if (!git("checkout", "--quiet", "--detach", release)) return refuse(`the demo release ${release} could not be checked out`);
  return { exitCode: 0, lines: [`use-release: OK demo runs ${release}, its schema is current; the next steps run that commit`] };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.argv.length > 2) {
    console.error("usage: DEMO_ORIGIN=https://demo.<domain> node scripts/demo/use-release.mjs");
    process.exit(2);
  }
  const { exitCode, lines } = await checkoutDemoRelease({ origin: process.env.DEMO_ORIGIN });
  for (const line of lines) (exitCode === 0 ? console.log : console.error)(line);
  process.exit(exitCode);
}
