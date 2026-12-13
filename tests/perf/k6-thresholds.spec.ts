/**
 * V2-15 15-05 (P1-41, 15-PLAN D-4): the k6 load test's thresholds, load model and guards, without k6 or a server.
 * perf/k6/thresholds.json is the shape journeys.js reads; perf/k6/lib.js is the code it runs (loopback refusal, the k6
 * thresholds, the Flight parser); scripts/perf/k6-world.ts resolves the four server actions from the served build.
 *
 * The p95 target is TEST_STRATEGY §8 item 8, "p95 < 1.5 s for patient open, booking and queue updates"; the scale is PO-13,
 * 5 clinics x 3 users. Both are pinned here as numbers (a test may not read docs/).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HEARTBEAT_MS } from "@/lib/live/live-core";
import {
  assertLoopbackBaseUrl,
  encodeActionArgs,
  JOURNEYS,
  k6Thresholds,
  NON_LOOPBACK_IPV4,
  parseActionResult,
  thinkSeconds,
  uuidV4,
} from "../../perf/k6/lib.js";
import { ACTIONS, resolveActionIds } from "../../scripts/perf/k6-world";

const ROOT = path.resolve(__dirname, "../..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "perf/k6/thresholds.json"), "utf8"));

/** TEST_STRATEGY §8 item 8 (p95 < 1.5 s), pinned. */
const TEST_STRATEGY_P95_MS = 1500;

describe("perf/k6/thresholds.json", () => {
  it("names every journey with the TEST_STRATEGY p95 (1500 ms), < 1 % failed requests and > 99 % checks", () => {
    expect(Object.keys(CONFIG.p95Ms).sort()).toEqual([...JOURNEYS].sort());
    expect(JOURNEYS).toEqual(["board", "heartbeat", "check_in", "consult_save", "rx_add", "payment"]);
    for (const j of JOURNEYS) expect(CONFIG.p95Ms[j], j).toBe(TEST_STRATEGY_P95_MS);
    expect(CONFIG.maxFailedRate).toBe(0.01);
    expect(CONFIG.minCheckRate).toBe(0.99);
  });

  it("is the PO-13 scale: 5 clinics x 3 users (receptionist, doctor, nurse) = 15 VUs", () => {
    expect(CONFIG.scale).toEqual({ clinics: 5, roles: ["receptionist", "doctor", "nurse"] });
    expect(CONFIG.scale.clinics * CONFIG.scale.roles.length).toBe(15);
  });

  it("beats at the app's own heartbeat (HEARTBEAT_MS) and every think-time range is a valid [min, max] in seconds", () => {
    expect(CONFIG.model.heartbeatSeconds * 1000).toBe(HEARTBEAT_MS);
    const ranges = [
      CONFIG.model.receptionist.checkInEverySeconds,
      CONFIG.model.receptionist.paymentEverySeconds,
      CONFIG.model.doctor.draftSaveEverySeconds,
    ];
    for (const r of ranges) {
      expect(r).toHaveLength(2);
      expect(r[0]).toBeGreaterThanOrEqual(CONFIG.model.heartbeatSeconds); // an action is checked once per beat
      expect(r[1]).toBeGreaterThanOrEqual(r[0]);
    }
    expect(Number.isInteger(CONFIG.model.doctor.draftSavesPerPatient) && CONFIG.model.doctor.draftSavesPerPatient > 0).toBe(true);
    expect(CONFIG.model.doctor.rxAddsPerPatient).toBeGreaterThanOrEqual(1);
  });

  it("seeds more rows per clinic than one run can consume at the model's fastest rates (no exhausted pool)", () => {
    const d = CONFIG.durationSeconds;
    const { receptionist, doctor } = CONFIG.model;
    expect(d).toBeGreaterThanOrEqual(300);
    expect(CONFIG.seed.bookedPerClinic).toBeGreaterThan(Math.ceil(d / receptionist.checkInEverySeconds[0]));
    expect(CONFIG.seed.toBillPerClinic).toBeGreaterThan(Math.ceil(d / receptionist.paymentEverySeconds[0]));
    expect(CONFIG.seed.inConsultPerClinic).toBeGreaterThan(Math.ceil(d / (doctor.draftSaveEverySeconds[0] * doctor.draftSavesPerPatient)));
  });
});

describe("k6Thresholds", () => {
  it("turns the file into k6 thresholds: a p95 and at least one request per journey, the rates, no exhausted pool", () => {
    const t = k6Thresholds(CONFIG);
    const expected: Record<string, string[]> = { http_req_failed: ["rate<0.01"], checks: ["rate>0.99"], pool_exhausted: ["count==0"] };
    for (const j of JOURNEYS) {
      expected[`http_req_duration{journey:${j}}`] = ["p(95)<1500"];
      expected[`http_reqs{journey:${j}}`] = ["count>0"];
    }
    expect(t).toEqual(expected);
  });

  it("refuses a file with a journey missing, an extra journey or a non-positive p95 (a missing threshold passes vacuously)", () => {
    const missing = { ...CONFIG.p95Ms };
    delete missing.rx_add;
    expect(() => k6Thresholds({ ...CONFIG, p95Ms: missing })).toThrow("p95Ms must name exactly");
    expect(() => k6Thresholds({ ...CONFIG, p95Ms: { ...CONFIG.p95Ms, login: 1500 } })).toThrow("p95Ms must name exactly");
    expect(() => k6Thresholds({ ...CONFIG, p95Ms: { ...CONFIG.p95Ms, payment: 0 } })).toThrow("p95Ms.payment must be a positive integer");
    expect(() => k6Thresholds({ ...CONFIG, maxFailedRate: 1 })).toThrow("maxFailedRate");
    expect(() => k6Thresholds({ ...CONFIG, minCheckRate: 0 })).toThrow("minCheckRate");
    expect(() => k6Thresholds({})).toThrow("no p95Ms");
  });
});

describe("loopback only (D-4)", () => {
  it.each([
    ["http://127.0.0.1:3100", "http://127.0.0.1:3100"],
    ["http://127.0.0.1:4000/", "http://127.0.0.1:4000"],
    ["http://localhost:3100", "http://localhost:3100"],
    ["http://[::1]:3100", "http://[::1]:3100"],
  ])("accepts %s", (raw, normalised) => {
    expect(assertLoopbackBaseUrl(raw)).toBe(normalised);
  });

  it.each([
    "https://staging.example.com",
    "https://clinicos.vercel.app",
    "http://10.0.0.5:3100",
    "http://192.168.1.10:3100",
    "http://127.0.0.1.nip.io:3100",
    "http://127.0.0.1@example.com",
    "http://localhost.example.com:3100",
    "ftp://127.0.0.1:3100",
    "http://127.0.0.1:3100?next=https://example.com",
    "http://127.0.0.1:99999",
    "",
  ])("refuses %s", (bad) => {
    expect(() => assertLoopbackBaseUrl(bad)).toThrow(/loopback|BASE_URL is required|bad port/);
  });

  it("refuses a missing BASE_URL", () => {
    expect(() => assertLoopbackBaseUrl(undefined)).toThrow("BASE_URL is required");
  });

  it("the k6 IP blacklist covers every IPv4 address except 127.0.0.0/8, with no overlap", () => {
    const blocks = NON_LOOPBACK_IPV4.map((cidr) => {
      const [ip, bits] = cidr.split("/");
      const start = ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
      return { start, size: 2 ** (32 - Number(bits)) };
    }).sort((a, b) => a.start - b.start);
    const loopback = { start: 127 * 2 ** 24, size: 2 ** 24 };
    // Together with 127.0.0.0/8 the blocks tile the whole space end to end.
    const tiles = [...blocks, loopback].sort((a, b) => a.start - b.start);
    let next = 0;
    for (const t of tiles) {
      expect(t.start % t.size, `aligned block at ${t.start}`).toBe(0);
      expect(t.start).toBe(next);
      next = t.start + t.size;
    }
    expect(next).toBe(2 ** 32);
    const covered = (a: number) => blocks.some((b) => a >= b.start && a < b.start + b.size);
    const ip = (s: string) => s.split(".").reduce((n, o) => n * 256 + Number(o), 0);
    for (const a of ["10.0.0.1", "172.16.0.1", "192.168.0.1", "8.8.8.8", "126.255.255.255", "128.0.0.0", "255.255.255.255"]) {
      expect(covered(ip(a)), a).toBe(true);
    }
    for (const a of ["127.0.0.1", "127.255.255.254"]) expect(covered(ip(a)), a).toBe(false);
  });
});

describe("server action calls", () => {
  it("reads the action's result from a React Flight response (row 0 points at the result row)", () => {
    const body = '0:{"a":"$@1","f":"","b":"build-1"}\n1:{"ok":true,"value":{"tokenNumber":7,"replayed":false}}\n';
    expect(parseActionResult(body)).toEqual({ ok: true, value: { tokenNumber: 7, replayed: false } });
    expect(parseActionResult('0:{"a":{"ok":false,"error":{"code":"CONFLICT"}},"f":""}\n')).toEqual({ ok: false, error: { code: "CONFLICT" } });
  });

  it("returns undefined for a body that is not a Flight response (an HTML error page, an empty body, a dangling reference)", () => {
    expect(parseActionResult("<!DOCTYPE html><html></html>")).toBeUndefined();
    expect(parseActionResult("")).toBeUndefined();
    expect(parseActionResult('0:{"a":"$@2"}\n1:{"ok":true}\n')).toBeUndefined();
    expect(parseActionResult("0:not json\n")).toBeUndefined();
  });

  it("encodes arguments as React's encodeReply does for plain values ($-prefixed strings escaped)", () => {
    expect(encodeActionArgs(["id-1", "normal", 3])).toBe('["id-1","normal",3]');
    expect(encodeActionArgs([{ note: "$5 off", n: null }])).toBe('[{"note":"$$5 off","n":null}]');
  });

  it("client request ids are v4 UUIDs (the commands' z.guid() accepts them)", () => {
    let i = 0;
    const id = uuidV4(() => (i++ * 37) % 256);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("think times stay inside their range", () => {
    expect(thinkSeconds([45, 75], () => 0)).toBe(45);
    expect(thinkSeconds([45, 75], () => 0.999999)).toBeLessThan(75);
  });
});

describe("resolveActionIds (the served build's server-reference-manifest)", () => {
  /** A `.next`-shaped dir whose manifest holds `entries`. */
  function buildWith(entries: Record<string, { exportedName: string; filename: string; workers: string[] }>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "k6-actions-"));
    fs.mkdirSync(path.join(dir, "server"), { recursive: true });
    const node = Object.fromEntries(
      Object.entries(entries).map(([id, e]) => [
        id,
        { exportedName: e.exportedName, filename: e.filename, workers: Object.fromEntries(e.workers.map((w) => [w, { moduleId: 1, async: false }])), layer: {} },
      ]),
    );
    fs.writeFileSync(path.join(dir, "server/server-reference-manifest.json"), JSON.stringify({ node, edge: {}, encryptionKey: "synthetic" }));
    return dir;
  }
  const all = Object.fromEntries(
    Object.entries(ACTIONS).map(([name, a], i) => [`40${String(i).padStart(40, "0")}`, { exportedName: name, filename: a.filename, workers: [a.worker] }]),
  );

  it("finds each journey action by export name, module and the page it is posted to", () => {
    const ids = resolveActionIds(buildWith(all));
    expect(Object.keys(ids).sort()).toEqual(["changePrescriptionAction", "checkInVisit", "collectPayment", "saveConsultationDraft"]);
    expect(ids.checkInVisit).toBe(Object.keys(all)[Object.keys(ACTIONS).indexOf("checkInVisit")]);
  });

  it("throws for a missing action, an action not served by the journey's page, and a duplicate (never skips a journey)", () => {
    const missing = { ...all };
    delete missing[Object.keys(all)[0]];
    expect(() => resolveActionIds(buildWith(missing))).toThrow("found 0 time(s)");
    const wrongPage = { ...all, [Object.keys(all)[0]]: { ...Object.values(all)[0], workers: ["app/(dashboard)/patients/page"] } };
    expect(() => resolveActionIds(buildWith(wrongPage))).toThrow("found 0 time(s)");
    const dup = { ...all, "4fffffffffffffffffffffffffffffffffffffffff": Object.values(all)[0] };
    expect(() => resolveActionIds(buildWith(dup))).toThrow("found 2 time(s)");
    expect(() => resolveActionIds(fs.mkdtempSync(path.join(os.tmpdir(), "k6-nobuild-")))).toThrow("missing");
  });
});
