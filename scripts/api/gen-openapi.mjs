#!/usr/bin/env node
/**
 * V2-12A 12A-05 (P2-09): generates the API v1 OpenAPI 3.1 document from the zod 4 contracts (`lib/api/contracts`,
 * `z.toJSONSchema`), so the published spec is the contract the handlers parse with.
 *
 *   node --import tsx scripts/api/gen-openapi.mjs           write lib/api/openapi/openapi.json
 *   node --import tsx scripts/api/gen-openapi.mjs --check   exit 1 when the committed file differs from the contracts
 *
 * The file lives in lib/api/openapi/ (not app/api/v1/openapi.json, which is the route that serves it).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const SPEC_PATH = resolve(root, "lib/api/openapi/openapi.json");

export async function buildSpec() {
  const { z } = await import("zod");
  const common = await import(resolve(root, "lib/api/contracts/common.ts"));
  const { API_OPERATIONS } = await import(resolve(root, "lib/api/contracts/resources.ts"));

  const schemas = {};
  // A named root comes back as a $ref into its own $defs: point every ref at the components instead.
  const rewriteRefs = (node) => {
    if (Array.isArray(node)) node.forEach(rewriteRefs);
    else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        if (k === "$ref" && typeof v === "string") node[k] = v.replace(/^#\/\$defs\//, "#/components/schemas/");
        else rewriteRefs(v);
      }
    }
    return node;
  };
  const toSchema = (s, io) => {
    // Named schemas (`.meta({ id })`) go to components and are referenced; everything else is inlined.
    const json = z.toJSONSchema(s, {
      target: "draft-2020-12",
      io,
      unrepresentable: "throw",
      uri: (id) => `#/components/schemas/${id}`,
    });
    const defs = json.$defs ?? {};
    delete json.$defs;
    delete json.$schema;
    for (const [id, def] of Object.entries(defs)) schemas[id] = rewriteRefs(def);
    rewriteRefs(json);
    if (json.id) {
      const id = json.id;
      delete json.id;
      schemas[id] = json;
      return { $ref: `#/components/schemas/${id}` };
    }
    return json;
  };
  const errorRef = toSchema(common.ErrorBody, "output");

  const paths = {};
  for (const op of Object.values(API_OPERATIONS)) {
    const parameters = [];
    if (op.pathParams) {
      for (const [name, s] of Object.entries(op.pathParams.shape)) {
        parameters.push({ name, in: "path", required: true, schema: toSchema(s, "input") });
      }
    }
    if (op.query) {
      for (const [name, s] of Object.entries(op.query.shape)) {
        const optional = s.safeParse(undefined).success;
        const schema = toSchema(s, "input");
        const description = schema.description;
        delete schema.description;
        parameters.push({ name, in: "query", required: !optional, ...(description ? { description } : {}), schema });
      }
    }
    if (op.idempotent) {
      parameters.push({
        name: "Idempotency-Key",
        in: "header",
        required: true,
        description: "Required on every write; kept 24 h. The same key with another body answers 422 IDEMPOTENCY_MISMATCH.",
        schema: { type: "string", minLength: 1, maxLength: 255 },
      });
    }
    const responses = {
      [String(op.successStatus)]: { description: "OK", content: { "application/json": { schema: toSchema(op.response, "output") } } },
    };
    for (const code of [...new Set(op.errors)].sort()) {
      const status = String(common.API_ERROR_STATUS[code]);
      responses[status] ??= { description: "", content: { "application/json": { schema: errorRef } } };
      responses[status].description = [responses[status].description, code].filter(Boolean).join(", ");
    }
    responses["500"] = { description: "INTERNAL", content: { "application/json": { schema: errorRef } } };
    paths[op.path] ??= {};
    paths[op.path][op.method] = {
      operationId: op.operationId,
      summary: op.summary,
      "x-scope": op.scope,
      security: [{ apiKey: [] }],
      ...(parameters.length ? { parameters } : {}),
      ...(op.body ? { requestBody: { required: true, content: { "application/json": { schema: toSchema(op.body, "input") } } } } : {}),
      responses,
    };
  }

  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  return {
    openapi: "3.1.0",
    info: {
      title: "ClinicQ API v1 (voice bot)",
      version: "1.0.0",
      description:
        "Appointments for a clinic's voice bot: free slots, the clinic's appointments, book, reschedule, cancel, and patient lookup by mobile. " +
        "Every request carries `Authorization: Bearer clq_live_...`; each key holds scopes (slots:read, appointments:read, appointments:write, " +
        "patients:lookup) and is limited to 120 requests a minute (600 per clinic). No clinical data is reachable.",
    },
    servers: [{ url: "/" }],
    paths: sorted(paths),
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer", bearerFormat: "clq_live_<48 hex>" } },
      schemas: sorted(schemas),
    },
  };
}

export function serialise(spec) {
  return `${JSON.stringify(spec, null, 2)}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = serialise(await buildSpec());
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(SPEC_PATH, "utf8");
    } catch {
      // missing file: differs
    }
    if (current !== text) {
      console.error(`openapi: ${SPEC_PATH} is not the spec the contracts generate. Run: node --import tsx scripts/api/gen-openapi.mjs`);
      process.exit(1);
    }
    console.log("openapi: committed spec matches the contracts");
  } else {
    writeFileSync(SPEC_PATH, text);
    console.log(`openapi: wrote ${SPEC_PATH}`);
  }
}
