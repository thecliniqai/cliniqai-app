#!/usr/bin/env node
/**
 * Realtime sizing against the Supabase Free plan (V2-15 15-03, decision D-8; the 09E hand-off "Realtime quota, monthly
 * messages and concurrent connections sized against clinics x devices x writes; the RUM sample rate for production").
 *
 * Pure arithmetic, no connection. The model is the one 09E built (09E-PLAN risk table; .planning/debug/today-signals-flake.md):
 *   - every write TRANSACTION of a clinic sends one private broadcast per changed domain (statement triggers,
 *     `private.clinic_bump`): signals = clinics x devices x writes per device-hour x open hours x domains per write;
 *   - Realtime meters each send once and each delivery to a subscribed device once more, so one signal costs
 *     1 + (open devices of that clinic) messages;
 *   - each open, visible tab holds one socket (channels close 60 s after a tab is hidden): peak connections =
 *     clinics x devices x tabs per device;
 *   - the per-second quota is averaged over 60 s; the busiest hour carries `peak-factor` times the mean hourly load.
 * RUM (09E-02): production samples NEXT_PUBLIC_RUM_SAMPLE_RATE = 0.25 of sessions; the estimate is compared with the
 * database caps `ops.rum_daily_cap()` (500 000 samples a day) and `ops.rum_user_daily_cap()` (20 000 per account).
 *
 * The Free plan limits below are Supabase's published Realtime quotas at the time of writing; the PO re-checks them on
 * the Supabase pricing page when running this (override with --limit-* flags). Over 70 % of any limit is WARN, over
 * 100 % is OVER (a free-tier upgrade trigger, docs/runbooks/free-tier-upgrade.md item 6).
 *
 * Usage: node scripts/prod/realtime-sizing.mjs [--clinics 5] [--devices 3] [--writes-per-device-hour 12] [--open-hours 10]
 *          [--domains-per-write 2] [--peak-factor 3] [--days-per-month 30] [--tabs-per-device 1]
 *          [--sessions-per-device-day 4] [--rum-samples-per-session 60] [--rum-rate 0.25]
 *          [--limit-connections 200] [--limit-messages-month 2000000] [--limit-messages-second 100] [--json]
 * Exit: 0 = every line within its limit (OK or WARN), 1 = at least one OVER, 2 = bad arguments.
 */
import { pathToFileURL } from "node:url";

export const FREE_LIMITS = Object.freeze({ connections: 200, messagesPerMonth: 2_000_000, messagesPerSecond: 100 });
export const RUM_CAPS = Object.freeze({ samplesPerDay: 500_000, samplesPerUserDay: 20_000 });
export const PRODUCTION_RUM_RATE = 0.25;
export const WARN_AT = 0.7;

export const DEFAULTS = Object.freeze({
  clinics: 5,
  devices: 3,
  writesPerDeviceHour: 12,
  openHours: 10,
  domainsPerWrite: 2,
  peakFactor: 3,
  daysPerMonth: 30,
  tabsPerDevice: 1,
  sessionsPerDeviceDay: 4,
  rumSamplesPerSession: 60,
  rumRate: PRODUCTION_RUM_RATE,
  limitConnections: FREE_LIMITS.connections,
  limitMessagesMonth: FREE_LIMITS.messagesPerMonth,
  limitMessagesSecond: FREE_LIMITS.messagesPerSecond,
});

function level(used, limit) {
  const share = limit > 0 ? used / limit : Infinity;
  return { used, limit, share, headroom: limit - used, status: share > 1 ? "OVER" : share > WARN_AT ? "WARN" : "OK" };
}

/** The sizing for one scenario. Every input is a finite number >= 0 (rates within 0..1); see {@link DEFAULTS}. */
export function computeSizing(input = {}) {
  const p = { ...DEFAULTS, ...input };
  for (const [k, v] of Object.entries(p)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`bad_input:${k}`);
  }
  if (p.rumRate > 1) throw new Error("bad_input:rumRate");
  if (p.openHours > 24) throw new Error("bad_input:openHours");

  const signalsPerHour = p.clinics * p.devices * p.writesPerDeviceHour * p.domainsPerWrite;
  const signalsPerDay = signalsPerHour * p.openHours;
  const costPerSignal = 1 + p.devices * p.tabsPerDevice;
  const messagesPerDay = signalsPerDay * costPerSignal;
  const messagesPerMonth = messagesPerDay * p.daysPerMonth;
  const peakMessagesPerSecond = (signalsPerHour * p.peakFactor * costPerSignal) / 3600;
  const connections = p.clinics * p.devices * p.tabsPerDevice;
  const rumSamplesPerDay = p.clinics * p.devices * p.sessionsPerDeviceDay * p.rumSamplesPerSession * p.rumRate;
  const rumSamplesPerUserDay = p.sessionsPerDeviceDay * p.rumSamplesPerSession * p.rumRate;

  const lines = {
    connections: level(connections, p.limitConnections),
    messagesPerMonth: level(messagesPerMonth, p.limitMessagesMonth),
    peakMessagesPerSecond: level(peakMessagesPerSecond, p.limitMessagesSecond),
    rumSamplesPerDay: level(rumSamplesPerDay, RUM_CAPS.samplesPerDay),
    rumSamplesPerUserDay: level(rumSamplesPerUserDay, RUM_CAPS.samplesPerUserDay),
  };
  // The largest clinic count that keeps every Realtime line within its limit, the other inputs unchanged.
  const perClinic = {
    connections: p.devices * p.tabsPerDevice,
    messagesPerMonth: p.clinics ? messagesPerMonth / p.clinics : 0,
    peakMessagesPerSecond: p.clinics ? peakMessagesPerSecond / p.clinics : 0,
  };
  const maxClinics = Math.min(
    perClinic.connections ? Math.floor(p.limitConnections / perClinic.connections) : Infinity,
    perClinic.messagesPerMonth ? Math.floor(p.limitMessagesMonth / perClinic.messagesPerMonth) : Infinity,
    perClinic.peakMessagesPerSecond ? Math.floor(p.limitMessagesSecond / perClinic.peakMessagesPerSecond) : Infinity,
  );
  const over = Object.values(lines).some((l) => l.status === "OVER");
  return { inputs: p, signalsPerDay, messagesPerDay, costPerSignal, lines, maxClinics, ok: !over };
}

const fmt = (n) => (Number.isInteger(n) ? n.toLocaleString("en-IN") : n.toLocaleString("en-IN", { maximumFractionDigits: 2 }));

export function renderSizing(r) {
  const p = r.inputs;
  const out = [];
  out.push("# Realtime sizing (Supabase Free plan) and production RUM sampling");
  out.push("");
  out.push(
    `Scenario: ${p.clinics} clinics x ${p.devices} devices (${p.tabsPerDevice} tab each), ${p.writesPerDeviceHour} writes per device-hour, ` +
      `${p.openHours} open hours, ${p.domainsPerWrite} domains per write, peak hour x${p.peakFactor}, ${p.daysPerMonth} days a month.`,
  );
  out.push(`Signals per day: ${fmt(r.signalsPerDay)}; messages per signal: ${r.costPerSignal} (1 send + ${r.costPerSignal - 1} deliveries); messages per day: ${fmt(r.messagesPerDay)}.`);
  out.push("");
  out.push("| Line | Estimate | Limit | Used | Headroom | Status |");
  out.push("|---|---|---|---|---|---|");
  const names = {
    connections: "Realtime concurrent connections (peak)",
    messagesPerMonth: "Realtime messages per month",
    peakMessagesPerSecond: "Realtime messages per second (peak hour, 60 s average)",
    rumSamplesPerDay: `RUM samples per day at rate ${p.rumRate} (ops.rum_daily_cap)`,
    rumSamplesPerUserDay: `RUM samples per account per day at rate ${p.rumRate} (ops.rum_user_daily_cap)`,
  };
  for (const [k, l] of Object.entries(r.lines)) {
    out.push(`| ${names[k]} | ${fmt(l.used)} | ${fmt(l.limit)} | ${(l.share * 100).toFixed(1)} % | ${fmt(l.headroom)} | ${l.status} |`);
  }
  out.push("");
  out.push(`Largest clinic count within every Realtime limit (other inputs unchanged): ${Number.isFinite(r.maxClinics) ? fmt(r.maxClinics) : "unbounded"}.`);
  out.push(`Production RUM sample rate: set NEXT_PUBLIC_RUM_SAMPLE_RATE=${PRODUCTION_RUM_RATE} in the Vercel production environment (D-8).`);
  out.push(r.ok ? "realtime-sizing: within limits" : "realtime-sizing: OVER a limit (free-tier upgrade trigger, docs/runbooks/free-tier-upgrade.md)");
  return out.join("\n");
}

const FLAGS = {
  "--clinics": "clinics",
  "--devices": "devices",
  "--writes-per-device-hour": "writesPerDeviceHour",
  "--open-hours": "openHours",
  "--domains-per-write": "domainsPerWrite",
  "--peak-factor": "peakFactor",
  "--days-per-month": "daysPerMonth",
  "--tabs-per-device": "tabsPerDevice",
  "--sessions-per-device-day": "sessionsPerDeviceDay",
  "--rum-samples-per-session": "rumSamplesPerSession",
  "--rum-rate": "rumRate",
  "--limit-connections": "limitConnections",
  "--limit-messages-month": "limitMessagesMonth",
  "--limit-messages-second": "limitMessagesSecond",
};

export function parseArgs(argv) {
  const input = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--json") json = true;
    else if (FLAGS[k]) {
      const v = argv[++i];
      if (v === undefined || !/^\d+(\.\d+)?$/.test(v)) throw new Error("bad_number");
      input[FLAGS[k]] = Number(v);
    } else throw new Error("unknown_argument");
  }
  return { input, json };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { input, json } = parseArgs(process.argv.slice(2));
    const r = computeSizing(input);
    process.stdout.write((json ? JSON.stringify(r, null, 2) : renderSizing(r)) + "\n");
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    const code = e instanceof Error && /^[a-z_]+(?::[A-Za-z]+)?$/.test(e.message) ? e.message : "refused";
    process.stderr.write(`realtime-sizing refused: ${code}\n`);
    process.exit(2);
  }
}
