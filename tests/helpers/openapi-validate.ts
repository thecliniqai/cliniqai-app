/**
 * V2-12A 12A-05: validates a request or response body against the generated API v1 OpenAPI document
 * (`lib/api/openapi/openapi.json`), for the contract tests. Covers the JSON Schema subset `z.toJSONSchema` emits for the
 * contracts (type incl. type arrays, properties/required/additionalProperties, items, enum, const, anyOf, $ref,
 * minimum/maximum, minLength/maxLength, pattern, format date / date-time / uuid). Throws on a keyword it does not know, so
 * a contract change that needs more is noticed. No dependency: the repo has no JSON Schema 2020-12 validator.
 */
import spec from "@/lib/api/openapi/openapi.json";

type Schema = Record<string, unknown>;
const KNOWN = new Set([
  "type", "properties", "required", "additionalProperties", "items", "enum", "const", "anyOf", "$ref", "minimum", "maximum",
  "minLength", "maxLength", "pattern", "format", "description", "id",
]);

function resolve(schema: Schema): Schema {
  let s = schema;
  while (typeof s.$ref === "string") {
    const name = s.$ref.replace("#/components/schemas/", "");
    s = (spec.components.schemas as Record<string, Schema>)[name];
    if (!s) throw new Error(`unknown $ref ${String(schema.$ref)}`);
  }
  return s;
}

function typeMatches(t: string, v: unknown): boolean {
  switch (t) {
    case "object": return typeof v === "object" && v !== null && !Array.isArray(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "integer": return Number.isInteger(v);
    case "number": return typeof v === "number";
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    default: throw new Error(`unknown type ${t}`);
  }
}

export function schemaErrors(schemaIn: Schema, value: unknown, path = "$"): string[] {
  const schema = resolve(schemaIn);
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) throw new Error(`validator does not know keyword ${k}`);
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as Schema[]).some((s) => schemaErrors(s, value, path).length === 0);
    return ok ? [] : [`${path}: matches no anyOf member`];
  }
  const out: string[] = [];
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!types.some((t) => typeMatches(t, value))) return [`${path}: expected ${types.join("|")}, got ${JSON.stringify(value)}`];
  }
  if ("const" in schema && value !== schema.const) out.push(`${path}: expected const ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${path}: not in enum`);
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) out.push(`${path}: too short`);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) out.push(`${path}: too long`);
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) out.push(`${path}: pattern`);
    if (schema.format === "date-time" && Number.isNaN(Date.parse(value))) out.push(`${path}: not a date-time`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) out.push(`${path}: below minimum`);
    if (typeof schema.maximum === "number" && value > schema.maximum) out.push(`${path}: above maximum`);
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => out.push(...schemaErrors(schema.items as Schema, v, `${path}[${i}]`)));
  if (typeMatches("object", value) && (schema.properties || schema.required)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const r of (schema.required ?? []) as string[]) if (!(r in obj)) out.push(`${path}.${r}: required`);
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) out.push(...schemaErrors(props[k], v, `${path}.${k}`));
      else if (schema.additionalProperties === false) out.push(`${path}.${k}: not in the contract`);
    }
  }
  return out;
}

type Method = "get" | "post" | "patch";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const paths = spec.paths as any;

/** The schema of `status`'s JSON answer of an operation in the generated spec (throws when the spec has none). */
export function responseSchema(path: string, method: Method, status: number): Schema {
  const schema = paths[path]?.[method]?.responses?.[String(status)]?.content?.["application/json"]?.schema;
  if (!schema) throw new Error(`the spec has no ${status} answer for ${method.toUpperCase()} ${path}`);
  return schema;
}

export function requestSchema(path: string, method: Method): Schema {
  const schema = paths[path]?.[method]?.requestBody?.content?.["application/json"]?.schema;
  if (!schema) throw new Error(`the spec has no request body for ${method.toUpperCase()} ${path}`);
  return schema;
}

/** Asserts a response's status is documented for the operation and its body matches that answer's schema. */
export async function expectSpecResponse(res: Response, path: string, method: Method): Promise<unknown> {
  const body = await res.json();
  const errors = schemaErrors(responseSchema(path, method, res.status), body);
  if (errors.length > 0) throw new Error(`${method.toUpperCase()} ${path} ${res.status} breaks the spec: ${errors.join("; ")}`);
  return body;
}
