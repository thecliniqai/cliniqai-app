/**
 * V2-15 15-01, roadmap §17.1 C50 as amended by errata X2 (PO-16 update, 15 Nov: a third-party voice bot): `/api/v1` is ALLOWED
 * in production but OFF BY DEFAULT, and on only per clinic. This replaces the planned "404 in a production build" test
 * (tests/prod/api-v1-404.spec.ts in 15-PLAN) with a default-off test at each of the three layers:
 *   1. env: a complete production profile without API_V1_ENABLED parses it as false, and the proxy then answers a plain 404
 *      (empty body, no pass-through) for every v1 route file and method, and the docs / openapi handlers answer 404 too;
 *   2. platform: platform_settings.api_v1_enabled defaults to false (the value a freshly migrated database starts with);
 *   3. clinic: tenant_api_settings.api_enabled defaults to false, and a new clinic has no switched-on row.
 * The scope tests that bound a switched-on API stay where they are (tests/api/api-v1-switch.spec.ts, the v1 voice-bot and
 * api-key specs). Synthetic values only.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { apiV1Enabled } from "@/lib/api/enabled";
import { GET as getOpenApi } from "@/app/api/v1/openapi.json/route";
import { GET as getDocs } from "@/app/api/v1/docs/route";
import { parseEnv } from "@/lib/env";
import { syntheticProductionEnv } from "@/scripts/prod/checks/lib.mjs";
import { psql } from "../helpers/sql";

const V1_ROOT = path.resolve(__dirname, "../../app/api/v1");
const SAMPLE_ID = "00000000-0000-4000-8000-000000000123";
const METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;

function v1Routes(): string[] {
  return (fs.readdirSync(V1_ROOT, { recursive: true }) as string[])
    .map((f) => f.split(path.sep).join("/"))
    .filter((f) => f === "route.ts" || f.endsWith("/route.ts"))
    .map((f) => {
      const dir = f.replace(/\/?route\.ts$/, "");
      const segments = dir ? dir.split("/").map((s) => (/^\[.+\]$/.test(s) ? SAMPLE_ID : s)) : [];
      return ["/api/v1", ...segments].join("/");
    })
    .sort();
}

/** The synthetic production profile in process.env, API_V1_ENABLED left unset (the default). */
function stubProduction() {
  const env = syntheticProductionEnv() as Record<string, string | undefined>;
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.stubEnv("API_V1_ENABLED", undefined);
}

describe("/api/v1 is off by default in production (errata X2)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("layer 1 (env): unset parses as false in the production tier", () => {
    const env = syntheticProductionEnv() as Record<string, string | undefined>;
    delete env.API_V1_ENABLED;
    const parsed = parseEnv(env);
    expect(parsed.APP_ENV).toBe("production");
    expect(parsed.API_V1_ENABLED).toBe(false);
  });

  it("layer 1 (env): with the production profile and no switch, every v1 route and method is a plain 404 at the proxy", async () => {
    stubProduction();
    expect(apiV1Enabled()).toBe(false);
    const routes = v1Routes();
    expect(routes.length).toBeGreaterThanOrEqual(6);
    for (const route of routes) {
      for (const method of METHODS) {
        const res = await proxy(new NextRequest(`https://app.synthetic-clinic.example.org${route}`, { method }));
        expect(res.status, `${method} ${route}`).toBe(404);
        expect(res.headers.get("x-middleware-next"), `${method} ${route}`).toBeNull();
        expect(await res.text()).toBe("");
      }
    }
  });

  it("layer 1 (env): the docs and openapi.json handlers answer 404 themselves (a proxy bypass alone does not reach them)", async () => {
    stubProduction();
    const docs = await getDocs();
    const spec = await getOpenApi();
    expect([docs.status, spec.status]).toEqual([404, 404]);
  });

  // The live row is not asserted: tests/api/v1-voice-bot-db.spec.ts switches it on for the rest of the lane by design. A fresh
  // database gets the row from its migration with the column default, which is what production starts with.
  it("layer 2 (platform): platform_settings.api_v1_enabled defaults to false", () => {
    expect(
      psql("select column_default from information_schema.columns where table_schema = 'public' and table_name = 'platform_settings' and column_name = 'api_v1_enabled'"),
    ).toEqual(["false"]);
  });

  it("layer 3 (clinic): tenant_api_settings.api_enabled defaults to false and a new clinic is not switched on", () => {
    expect(
      psql("select column_default from information_schema.columns where table_schema = 'public' and table_name = 'tenant_api_settings' and column_name = 'api_enabled'"),
    ).toEqual(["false"]);
    const out = psql(
      "begin; insert into public.tenants (id, name) values ('c1500000-0000-4000-8000-0000000000a1', 'Synthetic C1 API default clinic'); " +
        "select count(*) from public.tenant_api_settings where tenant_id = 'c1500000-0000-4000-8000-0000000000a1' and api_enabled; rollback;",
    );
    expect(out.filter((l) => /^\d+$/.test(l))).toEqual(["0"]);
  });
});
