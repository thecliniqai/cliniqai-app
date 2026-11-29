#!/usr/bin/env node
/**
 * V2-12A 12A-05 (C-2): the API v1 breaking-change gate. From the 12A baseline on, "backward compatible" means: compared with
 * `lib/api/openapi/openapi.baseline.json` (frozen at the end of 12A-05), the generated `lib/api/openapi/openapi.json` may add
 * paths, operations, optional request fields and response fields, but never
 *   - remove a path or an operation,
 *   - add a required request field, query parameter or header (or make an optional one required),
 *   - remove a response field of a success answer or change its type or format.
 * Exit 1 with one line per finding. `node scripts/api/openapi-breaking.mjs [baseline] [current]`; the CI static job runs it.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const METHODS = ["get", "put", "post", "patch", "delete"];

function deref(spec, node) {
  let n = node;
  const seen = new Set();
  while (n && typeof n === "object" && typeof n.$ref === "string" && !seen.has(n.$ref)) {
    seen.add(n.$ref);
    const parts = n.$ref.replace(/^#\//, "").split("/");
    n = parts.reduce((acc, k) => (acc == null ? acc : acc[k]), spec);
  }
  return n ?? {};
}

function typeOf(s) {
  return JSON.stringify([s.type ?? null, s.format ?? null, s.const ?? null]);
}

/** New required request fields (recursing into objects, arrays and union members by position). */
function requestFindings(base, cur, bSpec, cSpec, where, out) {
  const b = deref(bSpec, base);
  const c = deref(cSpec, cur);
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(c[key])) {
      c[key].forEach((member, i) => requestFindings(Array.isArray(b[key]) ? b[key][i] ?? {} : b, member, bSpec, cSpec, `${where}|${i}`, out));
    }
  }
  if (c.type === "array" && c.items) requestFindings(b.items ?? {}, c.items, bSpec, cSpec, `${where}[]`, out);
  const bRequired = new Set(b.required ?? []);
  for (const name of c.required ?? []) {
    if (!bRequired.has(name)) out.push(`${where}.${name}: newly required request field`);
  }
  for (const [name, prop] of Object.entries(c.properties ?? {})) {
    if (b.properties?.[name]) requestFindings(b.properties[name], prop, bSpec, cSpec, `${where}.${name}`, out);
  }
}

/** Removed or retyped response fields. */
function responseFindings(base, cur, bSpec, cSpec, where, out) {
  const b = deref(bSpec, base);
  const c = deref(cSpec, cur);
  if (typeOf(b) !== typeOf(c)) {
    out.push(`${where}: response type changed from ${typeOf(b)} to ${typeOf(c)}`);
    return;
  }
  if (b.type === "array" && b.items) responseFindings(b.items, c.items ?? {}, bSpec, cSpec, `${where}[]`, out);
  for (const [name, prop] of Object.entries(b.properties ?? {})) {
    if (!c.properties?.[name]) out.push(`${where}.${name}: response field removed`);
    else responseFindings(prop, c.properties[name], bSpec, cSpec, `${where}.${name}`, out);
  }
}

export function breakingChanges(baseline, current) {
  const out = [];
  for (const [path, bItem] of Object.entries(baseline.paths ?? {})) {
    const cItem = current.paths?.[path];
    if (!cItem) {
      out.push(`${path}: path removed`);
      continue;
    }
    for (const method of METHODS) {
      const bOp = bItem[method];
      if (!bOp) continue;
      const cOp = cItem[method];
      const id = `${method.toUpperCase()} ${path}`;
      if (!cOp) {
        out.push(`${id}: operation removed`);
        continue;
      }
      const bParams = new Map((bOp.parameters ?? []).map((p) => [`${p.in}:${p.name.toLowerCase()}`, p]));
      for (const p of cOp.parameters ?? []) {
        const prev = bParams.get(`${p.in}:${p.name.toLowerCase()}`);
        if (p.required && !prev?.required) out.push(`${id} ${p.in} ${p.name}: newly required parameter`);
      }
      const cBody = cOp.requestBody?.content?.["application/json"]?.schema;
      const bBody = bOp.requestBody?.content?.["application/json"]?.schema;
      if (cBody) {
        if (!bBody && cOp.requestBody.required) out.push(`${id}: newly required request body`);
        else if (bBody) requestFindings(bBody, cBody, baseline, current, `${id} body`, out);
      }
      for (const [status, bRes] of Object.entries(bOp.responses ?? {})) {
        if (!/^2/.test(status)) continue;
        const cRes = cOp.responses?.[status];
        const bSchema = bRes.content?.["application/json"]?.schema;
        if (!cRes) {
          out.push(`${id} ${status}: success response removed`);
          continue;
        }
        if (bSchema) responseFindings(bSchema, cRes.content?.["application/json"]?.schema ?? {}, baseline, current, `${id} ${status}`, out);
      }
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [basePath, curPath] = [
    process.argv[2] ?? resolve(root, "lib/api/openapi/openapi.baseline.json"),
    process.argv[3] ?? resolve(root, "lib/api/openapi/openapi.json"),
  ];
  const findings = breakingChanges(JSON.parse(readFileSync(basePath, "utf8")), JSON.parse(readFileSync(curPath, "utf8")));
  if (findings.length > 0) {
    console.error(`openapi-breaking: ${findings.length} breaking change(s) against the baseline:`);
    for (const f of findings) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log("openapi-breaking: no breaking change against the baseline");
}
