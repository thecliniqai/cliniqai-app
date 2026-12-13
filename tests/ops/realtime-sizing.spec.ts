/**
 * V2-15 15-03 (D-8): `scripts/prod/realtime-sizing.mjs` arithmetic against the Supabase Free Realtime limits, and the
 * production RUM sample rate (25 %). Pure numbers; no connection.
 *
 * Default scenario (PO-13 scale, 5 clinics x 3 devices): 5 x 3 x 12 writes/h x 2 domains = 360 signals/h, x 10 h =
 * 3 600 signals/day; each costs 1 send + 3 deliveries = 4 messages: 14 400/day, 432 000/month (21.6 % of 2 000 000);
 * peak hour x3: 360 x 3 x 4 / 3600 = 1.2 msg/s (1.2 % of 100); 15 connections (7.5 % of 200); RUM at 0.25: 5 x 3 x 4
 * sessions x 60 samples x 0.25 = 900/day. The largest clinic count within every Realtime limit is 23 (monthly messages:
 * 2 000 000 / 86 400 per clinic). Over 70 % is WARN, over 100 % is OVER (exit 1).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeSizing, FREE_LIMITS, PRODUCTION_RUM_RATE, renderSizing } from "@/scripts/prod/realtime-sizing.mjs";
import { ROOT } from "../ci/run-checker";

const SCRIPT = path.join(ROOT, "scripts/prod/realtime-sizing.mjs");
const cli = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });

describe("computeSizing", () => {
  it("computes the default scenario against the Free limits", () => {
    const r = computeSizing();
    expect(FREE_LIMITS).toEqual({ connections: 200, messagesPerMonth: 2_000_000, messagesPerSecond: 100 });
    expect(PRODUCTION_RUM_RATE).toBe(0.25);
    expect(r.signalsPerDay).toBe(3600);
    expect(r.costPerSignal).toBe(4);
    expect(r.messagesPerDay).toBe(14_400);
    expect(r.lines.messagesPerMonth).toMatchObject({ used: 432_000, limit: 2_000_000, headroom: 1_568_000, status: "OK" });
    expect(r.lines.messagesPerMonth.share).toBeCloseTo(0.216, 6);
    expect(r.lines.peakMessagesPerSecond.used).toBeCloseTo(1.2, 9);
    expect(r.lines.connections).toMatchObject({ used: 15, limit: 200, headroom: 185, status: "OK" });
    expect(r.lines.rumSamplesPerDay).toMatchObject({ used: 900, limit: 500_000, status: "OK" });
    expect(r.lines.rumSamplesPerUserDay).toMatchObject({ used: 60, limit: 20_000, status: "OK" });
    expect(r.maxClinics).toBe(23);
    expect(r.ok).toBe(true);
  });

  it("marks WARN above 70 % and OVER above 100 %, and OVER fails the run", () => {
    // 50 clinics x 3 devices = 150 connections = 75 % (WARN); messages 4 320 000 a month = 216 % (OVER).
    const r = computeSizing({ clinics: 50 });
    expect(r.lines.connections).toMatchObject({ used: 150, status: "WARN" });
    expect(r.lines.messagesPerMonth).toMatchObject({ used: 4_320_000, status: "OVER" });
    expect(r.ok).toBe(false);
    // Exactly at the limit is not over.
    const atLimit = computeSizing({ clinics: 1, devices: 200, writesPerDeviceHour: 0 });
    expect(atLimit.lines.connections).toMatchObject({ used: 200, share: 1, status: "WARN" });
    expect(atLimit.ok).toBe(true);
  });

  it("scales deliveries with open devices (a signal costs 1 + devices x tabs)", () => {
    const r = computeSizing({ devices: 4, tabsPerDevice: 2 });
    expect(r.costPerSignal).toBe(9);
    expect(r.lines.connections.used).toBe(40);
  });

  it("refuses negative or out-of-range inputs", () => {
    expect(() => computeSizing({ clinics: -1 })).toThrow("bad_input:clinics");
    expect(() => computeSizing({ rumRate: 1.5 })).toThrow("bad_input:rumRate");
    expect(() => computeSizing({ openHours: 25 })).toThrow("bad_input:openHours");
  });
});

describe("CLI", () => {
  it("exit 0 within limits, printing the table and the production RUM rate", () => {
    const r = cli([]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(renderSizing(computeSizing()) + "\n");
    expect(r.stdout).toContain("NEXT_PUBLIC_RUM_SAMPLE_RATE=0.25");
    expect(r.stdout).toContain("realtime-sizing: within limits");
  });

  it("exit 1 when a line is OVER; exit 2 on a bad argument", () => {
    const over = cli(["--clinics", "100"]);
    expect(over.status).toBe(1);
    expect(over.stdout).toContain("OVER a limit");
    const json = JSON.parse(cli(["--clinics", "100", "--json"]).stdout) as { ok: boolean };
    expect(json.ok).toBe(false);
    expect(cli(["--clinics", "-3"]).status).toBe(2);
    expect(cli(["--url", "x"]).stderr).toBe("realtime-sizing refused: unknown_argument\n");
  });
});
