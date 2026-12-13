/**
 * k6 load test at the PO-13 scale (V2-15 15-05, P1-41, 15-PLAN D-4): 5 clinics x 3 users (receptionist, doctor, nurse), one VU
 * per user, for `durationSeconds` of perf/k6/thresholds.json. Against the LOCAL e2e server only: BASE_URL must be loopback
 * (perf/k6/lib.js `assertLoopbackBaseUrl`), no redirect is followed and k6 refuses every non-loopback IPv4 address.
 *
 * Run it through scripts/perf/k6-run.mjs (it starts the guarded e2e server, seeds and signs in the synthetic world, runs k6 and
 * removes the world). Inputs: `-e BASE_URL=http://127.0.0.1:<3100+offset>` and `-e WORLD_FILE=<.cache/k6-run/world.json>`
 * (the users' Cookie headers, the server action ids and each user's pool of synthetic visits; never uploaded).
 *
 * What each user does, every heartbeat (12 s, the app's HEARTBEAT_MS):
 *   - every user: `GET /api/live/state` (journey `heartbeat`); when the queue or schedule version moved, `GET
 *     /api/today/board?mode=<role's mode>` (journey `board`), as the live client re-reads.
 *   - receptionist: checks in the next booked visit (`checkInVisit`, journey `check_in`) and collects the next bill
 *     (`collectPayment`, journey `payment`) at the model's intervals, then re-reads the board.
 *   - doctor: saves the consult draft (`saveConsultationDraft`, journey `consult_save`) at the model's interval, adds one Rx
 *     line per patient (`changePrescriptionAction`, journey `rx_add`), then moves to the next patient.
 *   - nurse: heartbeat and board only.
 * Thresholds (k6Thresholds): p95 per journey from TEST_STRATEGY (1500 ms), failed requests < 1 %, checks > 99 %, and no
 * exhausted pool. Output: the end-of-test summary (handleSummary) as JSON and markdown in SUMMARY_DIR (default test-results/k6/; not K6_OUT, which k6 reads as its output option).
 */
import http from "k6/http";
import { check, sleep } from "k6";
import exec from "k6/execution";
import { Counter } from "k6/metrics";
import {
  assertLoopbackBaseUrl,
  encodeActionArgs,
  JOURNEYS,
  k6Thresholds,
  NON_LOOPBACK_IPV4,
  parseActionResult,
  thinkSeconds,
  uuidV4,
} from "./lib.js";

const CONFIG = JSON.parse(open("./thresholds.json"));
const BASE = assertLoopbackBaseUrl(__ENV.BASE_URL);
if (!__ENV.WORLD_FILE) throw new Error("k6: WORLD_FILE is required (scripts/perf/k6-run.mjs writes it)");
const WORLD = JSON.parse(open(__ENV.WORLD_FILE));
// The world's server must be the one under load (run.mjs writes both from the same lane offset).
if (assertLoopbackBaseUrl(WORLD.baseUrl) !== BASE) throw new Error("k6: WORLD_FILE was written for another server");
const USERS = WORLD.users;
const EXPECTED_USERS = CONFIG.scale.clinics * CONFIG.scale.roles.length;
if (!Array.isArray(USERS) || USERS.length !== EXPECTED_USERS) {
  throw new Error(`k6: the world has ${USERS?.length} user(s); thresholds.json scale needs ${EXPECTED_USERS}`);
}
const MODEL = CONFIG.model;
const MODE = { receptionist: "front", doctor: "doctor", nurse: "triage" };
const OUT_DIR = (__ENV.SUMMARY_DIR || "test-results/k6").replace(/\/+$/, "");

const poolExhausted = new Counter("pool_exhausted");

export const options = {
  scenarios: {
    clinic_day: {
      executor: "constant-vus",
      vus: EXPECTED_USERS,
      duration: `${CONFIG.durationSeconds}s`,
      gracefulStop: "30s",
    },
  },
  thresholds: k6Thresholds(CONFIG),
  maxRedirects: 0,
  blacklistIPs: NON_LOOPBACK_IPV4,
  discardResponseBodies: false,
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "max", "count"],
  // Each journey's p95 shows in the summary even when it passed.
  tags: { lane: "k6-local" },
};

const randomByte = () => Math.floor(Math.random() * 256);

/** Per-VU state: which user this VU is, its position in its pools, and the next time each action is due (seconds). */
let state = null;

function init() {
  const user = USERS[exec.vu.idInTest - 1];
  const now = Date.now() / 1000;
  return {
    user,
    versions: null,
    next: {
      checkIn: now + thinkSeconds(MODEL.receptionist.checkInEverySeconds),
      payment: now + thinkSeconds(MODEL.receptionist.paymentEverySeconds),
      draftSave: now + thinkSeconds(MODEL.doctor.draftSaveEverySeconds),
    },
    booked: 0,
    toBill: 0,
    consult: 0,
    savesThisPatient: 0,
    rxThisPatient: 0,
  };
}

function headers(extra) {
  return Object.assign({ Cookie: state.user.cookie, Origin: BASE }, extra || {});
}

/** The JSON body of a 200 response, or null (never throws: a broken body fails the check, not the VU). */
function json200(res) {
  if (res.status !== 200) return null;
  try {
    return JSON.parse(res.body);
  } catch {
    return null;
  }
}

function heartbeat() {
  const res = http.get(`${BASE}/api/live/state`, { headers: headers(), tags: { journey: "heartbeat", name: "GET /api/live/state" } });
  const body = json200(res);
  const ok = body !== null && typeof body.versions === "object" && body.versions !== null;
  check(res, { "heartbeat 200 with versions": () => ok });
  return ok ? body.versions : null;
}

function board() {
  const res = http.get(`${BASE}/api/today/board?mode=${MODE[state.user.role]}`, {
    headers: headers(),
    tags: { journey: "board", name: "GET /api/today/board" },
  });
  const body = json200(res);
  check(res, { "board 200 with rows": () => body !== null && Array.isArray(body.rows) });
}

/** A server action call (POST to the page that serves it, `Next-Action: <id>`); returns the action's result value. */
function action(name, page, args, journey) {
  const res = http.post(`${BASE}${page}`, encodeActionArgs(args), {
    headers: headers({
      "Next-Action": WORLD.actions[name],
      Accept: "text/x-component",
      "Content-Type": "text/plain;charset=UTF-8",
    }),
    tags: { journey, name: `action ${name}` },
  });
  const result = res.status === 200 ? parseActionResult(res.body) : undefined;
  check(res, { [`${journey} ok`]: () => res.status === 200 && result !== undefined && result !== null && result.ok === true });
  return result;
}

function nextFrom(pool, index, journey) {
  const list = state.user.pool[pool] || [];
  if (index >= list.length) {
    poolExhausted.add(1, { journey });
    return null;
  }
  return list[index];
}

function receptionist(now) {
  let saved = false;
  if (now >= state.next.checkIn) {
    state.next.checkIn = now + thinkSeconds(MODEL.receptionist.checkInEverySeconds);
    const visit = nextFrom("booked", state.booked++, "check_in");
    if (visit) {
      action("checkInVisit", "/today", [visit.visitId, "normal", uuidV4(randomByte), visit.rowVersion], "check_in");
      saved = true;
    }
  }
  if (now >= state.next.payment) {
    state.next.payment = now + thinkSeconds(MODEL.receptionist.paymentEverySeconds);
    const visit = nextFrom("toBill", state.toBill++, "payment");
    if (visit) {
      action(
        "collectPayment",
        "/today",
        [
          {
            visit_id: visit.visitId,
            patient_id: visit.patientId,
            items: [{ item_type: "consultation", description: "Consultation", unit_price: 500, quantity: 1 }],
            discount: 0,
            tax: 0,
            amount: 500,
            payment_method: "cash",
            client_request_id: uuidV4(randomByte),
            expected_invoice_version: null,
          },
        ],
        "payment",
      );
      saved = true;
    }
  }
  return saved;
}

function doctor(now) {
  if (now < state.next.draftSave) return false;
  state.next.draftSave = now + thinkSeconds(MODEL.doctor.draftSaveEverySeconds);
  const visit = nextFrom("consults", state.consult, "consult_save");
  if (!visit) return false;
  const page = `/consultation/${visit.visitId}`;
  const saves = state.savesThisPatient + 1;
  const result = action(
    "saveConsultationDraft",
    page,
    [
      {
        visit_id: visit.visitId,
        expected_version: visit.draftVersion,
        patch: { clinical_notes: `Synthetic load note ${saves}: fever two days, no red flags.`, advice: ["Fluids", "Rest"] },
        client_request_id: uuidV4(randomByte),
      },
    ],
    "consult_save",
  );
  if (result && result.ok === true) visit.draftVersion = result.value.draftVersion;
  state.savesThisPatient = saves;
  if (state.rxThisPatient < MODEL.doctor.rxAddsPerPatient) {
    action(
      "changePrescriptionAction",
      page,
      [
        {
          visit_id: visit.visitId,
          changes: { add: [{ medicine_name: "Paracetamol 500 mg", dosage: "1 tablet", timing: "After food", duration: "3 days" }] },
          client_request_id: uuidV4(randomByte),
        },
      ],
      "rx_add",
    );
    state.rxThisPatient++;
  }
  if (state.savesThisPatient >= MODEL.doctor.draftSavesPerPatient) {
    state.consult++;
    state.savesThisPatient = 0;
    state.rxThisPatient = 0;
  }
  return true;
}

/** One heartbeat period of one user. */
export default function clinicDayTick() {
  if (state === null) state = init();
  const started = Date.now() / 1000;
  const versions = heartbeat();
  const moved =
    versions !== null &&
    (state.versions === null || versions.queue !== state.versions.queue || versions.schedule !== state.versions.schedule);
  if (versions !== null) state.versions = versions;
  let saved = false;
  if (state.user.role === "receptionist") saved = receptionist(started);
  else if (state.user.role === "doctor") saved = doctor(started);
  if (moved || saved) board();
  const left = MODEL.heartbeatSeconds - (Date.now() / 1000 - started);
  if (left > 0) sleep(left);
}

/** The end-of-test summary: per-journey p95 against its threshold, as JSON and markdown (no cookie, id or name). */
export function handleSummary(data) {
  const rows = JOURNEYS.map((j) => {
    const metric = data.metrics[`http_req_duration{journey:${j}}`];
    const p95 = metric ? metric.values["p(95)"] : null;
    const count = metric ? metric.values.count : 0;
    const reqs = data.metrics[`http_reqs{journey:${j}}`];
    const allOk = (m) => !!m && !!m.thresholds && Object.values(m.thresholds).every((t) => t.ok);
    // Both thresholds of the journey: its p95 and at least one request.
    const ok = allOk(metric) && allOk(reqs);
    return { journey: j, p95Ms: p95 === null ? null : Math.round(p95), count, thresholdMs: CONFIG.p95Ms[j], ok };
  });
  const failed = data.metrics.http_req_failed ? data.metrics.http_req_failed.values.rate : null;
  const checks = data.metrics.checks ? data.metrics.checks.values.rate : null;
  const exhausted = data.metrics.pool_exhausted ? data.metrics.pool_exhausted.values.count : 0;
  const summary = {
    tool: "k6",
    scale: `${CONFIG.scale.clinics} clinics x ${CONFIG.scale.roles.length} users (${CONFIG.scale.roles.join(", ")})`,
    durationSeconds: Math.round((data.state && data.state.testRunDurationMs ? data.state.testRunDurationMs : CONFIG.durationSeconds * 1000) / 1000),
    journeys: rows,
    httpReqFailedRate: failed,
    checksRate: checks,
    poolExhausted: exhausted,
  };
  const md = [
    "### k6 load test (local e2e server, PO-13 scale)",
    "",
    `${summary.scale}, ${summary.durationSeconds} s. p95 targets: TEST_STRATEGY §8 item 8.`,
    "",
    "| Journey | Requests | p95 (ms) | Threshold (ms) | Status |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.journey} | ${r.count} | ${r.p95Ms === null ? "n/a" : r.p95Ms} | < ${r.thresholdMs} | ${r.ok ? "ok" : "FAIL"} |`),
    "",
    `Failed requests: ${failed === null ? "n/a" : (failed * 100).toFixed(2)} % (< ${CONFIG.maxFailedRate * 100} %). Checks: ${
      checks === null ? "n/a" : (checks * 100).toFixed(2)
    } % (> ${CONFIG.minCheckRate * 100} %). Exhausted pools: ${exhausted}.`,
    "",
  ].join("\n");
  return {
    [`${OUT_DIR}/summary.json`]: `${JSON.stringify(summary, null, 2)}\n`,
    [`${OUT_DIR}/summary.md`]: md,
    stdout: `${md}\n`,
  };
}
