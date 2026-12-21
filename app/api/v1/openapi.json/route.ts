import spec from "@/lib/api/openapi/openapi.json";
import { apiV1Enabled, apiV1NotFound } from "@/lib/api/enabled";

/**
 * The API v1 OpenAPI 3.1 document, generated from the zod contracts (V2-12A 12A-05: `scripts/api/gen-openapi.mjs` writes
 * `lib/api/openapi/openapi.json`; this route directory owns the public path, so the file lives in lib/). Off with the
 * `/api/v1` switch (AR2-H2: checked here as well as in the proxy).
 */
export async function GET(): Promise<Response> {
  if (!apiV1Enabled()) return apiV1NotFound();
  return Response.json(spec, { status: 200, headers: { "Cache-Control": "public, max-age=3600" } });
}
