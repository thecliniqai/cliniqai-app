/**
 * V2-15 15-03 (inherited V2-04 item: "`ops.error_events` DPDP erasure if ids are filled"): the error sink's
 * `tenant_id` and `user_id` columns stay NULL, so no error row is personal data that a clinic's or a person's erasure
 * (13C-04 map) would have to find. The columns exist and `public.ops_ingest_error` would accept them; the guarantee is
 * that no app producer ever sends them.
 *
 * Every app producer of error events, through the real sink into the local stack:
 *   - server errors (`reportRequestError`, what `instrumentation.ts` `onRequestError` calls) with a signed-in-looking
 *     request (cookie and authorization headers, a request id) and a dynamic route;
 *   - CSP violation reports (`POST /api/csp-report`);
 *   - client render errors (`buildClientRenderEvent`, what `features/observability/actions.ts` sends).
 * Each stored row is found and its tenant_id and user_id are NULL. The event shape itself has no id keys.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ERROR_EVENT_KEYS, buildErrorEvent } from "@/lib/observability/error-event";
import { buildClientRenderEvent, resetClientKeyState } from "@/lib/observability/client-render-event";
import { reportRequestError, resetSinkFloodState, sendErrorEvent } from "@/lib/observability/sink";
import { LOCAL_ERROR_INGEST_KEY } from "../setup/test-env";
import { psql } from "../helpers/sql";

const { POST: postCspReport } = await import("@/app/api/csp-report/route");

const TAG = Array.from(randomBytes(10), (b) => String.fromCharCode(97 + (b % 26))).join("");
const START = new Date().toISOString();
const requestIds: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(() => {
  if (requestIds.length) psql(`delete from ops.error_events where request_id in (${requestIds.map((id) => `'${id}'`).join(",")})`);
  psql(`delete from ops.error_events where message like 'ids-spec ${TAG}%'`);
  // The CSP and render rows this file wrote (files run one at a time, so nothing else wrote these since START).
  psql(`delete from ops.error_events where first_seen >= '${START}' and (error_code = 'CSP_VIOLATION' or route_type = 'render')`);
});

/** `tenant_id|user_id` of the rows matching `where` (ISO-safe synthetic predicates only). */
function idsOf(where: string): string[] {
  return psql(`select coalesce(tenant_id::text, 'null') || '|' || coalesce(user_id::text, 'null') from ops.error_events where ${where}`);
}

function useSink(): void {
  vi.stubEnv("ERROR_INGEST_KEY", LOCAL_ERROR_INGEST_KEY);
  resetSinkFloodState();
}

describe("ops.error_events: tenant_id and user_id stay null (15-03)", () => {
  it("the event shape has no id keys, and every builder's output keeps to it", () => {
    expect(ERROR_EVENT_KEYS).not.toContain("tenant_id");
    expect(ERROR_EVENT_KEYS).not.toContain("user_id");
    const server = buildErrorEvent(new Error("x"), { method: "GET", headers: { "x-request-id": randomUUID() } }, undefined, {
      environment: "test",
      release: null,
      root: process.cwd(),
    });
    const client = buildClientRenderEvent({ name: "TypeError", route: "/patients/[id]" }, { environment: "test", release: null });
    for (const event of [server, client]) expect(Object.keys(event).sort()).toEqual([...ERROR_EVENT_KEYS].sort());
  });

  it("a server error from a signed-in-looking request is stored without a tenant or user id", async () => {
    useSink();
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const requestId = randomUUID();
    requestIds.push(requestId);
    const tenantId = randomUUID();
    const userId = randomUUID();
    const err = Object.assign(new Error(`ids-spec ${TAG} server`), { name: "IdsSpecError" });
    const { outcome } = await reportRequestError(
      err,
      {
        path: `/patients/${tenantId}?user=${userId}`,
        method: "POST",
        headers: {
          "x-request-id": requestId,
          cookie: `sb-access-token=synthetic; tenant=${tenantId}`,
          authorization: "Bearer synthetic-not-a-token",
          "x-tenant-id": tenantId,
          "x-user-id": userId,
        },
      },
      { routePath: "/patients/[id]", routeType: "route" },
    );
    expect(outcome).toBe("sent");
    expect(idsOf(`request_id = '${requestId}'`)).toEqual(["null|null"]);
    const stored = psql(`select row_to_json(e)::text from ops.error_events e where request_id = '${requestId}'`).join("");
    expect(stored).not.toContain(tenantId);
    expect(stored).not.toContain(userId);
  });

  it("a CSP violation report is stored without a tenant or user id", async () => {
    useSink();
    const blocked = `https://ids-${TAG}.example.test/x.js`;
    const res = await postCspReport(
      new NextRequest("http://localhost/api/csp-report", {
        method: "POST",
        headers: { "content-type": "application/csp-report", "x-forwarded-for": "2001:db8::15:3" },
        body: JSON.stringify({
          "csp-report": { "document-uri": "http://localhost/patients", "violated-directive": "script-src-elem", "effective-directive": "script-src-elem", "blocked-uri": blocked },
        }),
      }),
    );
    expect(res.status).toBe(204);
    const rows = idsOf(`error_code = 'CSP_VIOLATION' and last_seen >= '${START}'`);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) expect(row).toBe("null|null");
  });

  it("a client render error is stored without a tenant or user id", async () => {
    useSink();
    resetClientKeyState();
    const event = buildClientRenderEvent({ name: "IdsSpecRenderError", route: "/patients/[id]" }, { environment: "test", release: null });
    expect(await sendErrorEvent(event)).toBe("sent");
    const rows = idsOf(`route_type = 'render' and last_seen >= '${START}'`);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) expect(row).toBe("null|null");
  });
});
