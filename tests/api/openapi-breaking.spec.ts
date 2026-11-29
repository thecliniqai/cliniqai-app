/**
 * V2-12A 12A-05 (C-2): the API v1 breaking-change gate (`scripts/api/openapi-breaking.mjs`) and the generated spec.
 * The committed spec is what the zod contracts generate (`gen-openapi.mjs --check` semantics), it has no breaking change
 * against the frozen baseline, and each breaking edit of a copy of it is caught: a removed path, a removed operation, a
 * newly required request field or header, a removed or retyped response field. Additive edits pass.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { breakingChanges } from "../../scripts/api/openapi-breaking.mjs";
import { buildSpec, serialise } from "../../scripts/api/gen-openapi.mjs";

const ROOT = path.resolve(__dirname, "../..");
const read = (p: string) => JSON.parse(readFileSync(path.join(ROOT, p), "utf8"));
const current = () => read("lib/api/openapi/openapi.json");
const baseline = read("lib/api/openapi/openapi.baseline.json");
const check = (spec: unknown): string[] => breakingChanges(baseline, spec);

describe("API v1 OpenAPI", () => {
  it("the committed spec is exactly what the contracts generate", async () => {
    expect(serialise(await buildSpec())).toBe(readFileSync(path.join(ROOT, "lib/api/openapi/openapi.json"), "utf8"));
  });

  it("the committed spec has no breaking change against the baseline", () => {
    expect(check(current())).toEqual([]);
  });

  it("additive changes pass: a new path, a new optional field, a new response field", () => {
    const s = current();
    s.paths["/api/v1/new"] = { get: { responses: {} } };
    s.components.schemas.NewPatient.properties.nickname = { type: "string" };
    s.components.schemas.Appointment.properties.room = { type: "string" };
    expect(check(s)).toEqual([]);
  });

  it("catches a removed path and a removed operation", () => {
    const s = current();
    delete s.paths["/api/v1/slots"];
    delete s.paths["/api/v1/appointments"].post;
    expect(check(s)).toEqual(expect.arrayContaining(["/api/v1/slots: path removed", "POST /api/v1/appointments: operation removed"]));
  });

  it("catches a newly required request field and a newly required header", () => {
    const s = current();
    s.components.schemas.NewPatient.required.push("date_of_birth");
    s.paths["/api/v1/slots"].get.parameters.push({ name: "X-Clinic", in: "header", required: true, schema: { type: "string" } });
    const found = check(s);
    expect(found.some((f) => f.includes("new_patient.date_of_birth: newly required request field"))).toBe(true);
    expect(found).toContain("GET /api/v1/slots header X-Clinic: newly required parameter");
  });

  it("catches a removed and a retyped response field", () => {
    const s = current();
    delete s.components.schemas.Appointment.properties.version;
    s.components.schemas.Appointment.properties.duration_minutes = { type: "string" };
    const found = check(s);
    expect(found.some((f) => f.endsWith(".version: response field removed"))).toBe(true);
    expect(found.some((f) => f.includes(".duration_minutes: response type changed"))).toBe(true);
  });
});
