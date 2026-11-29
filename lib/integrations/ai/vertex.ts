import "server-only";

import { createVertex } from "@ai-sdk/google-vertex";
import { generateText, Output } from "ai";
import { AI_VERTEX_LOCATION } from "@/lib/env";
import { log } from "@/lib/log";
import type { AiRuntimeConfig } from "./config";
import { AiProviderError, type AiProvider, type AiStructuredRequest, type AiStructuredResult } from "./provider";

/**
 * The Vertex AI adapter (AI_STRATEGY §3.2; 12B-PLAN 12B-01 step 3, D-2, D-3, D-6). The only module besides `fake.ts` that imports the AI SDK
 * (ESLint boundary: `ai` and `@ai-sdk/*` only under lib/integrations/ai/**).
 *
 * - Host asserted: every request must go to `asia-south1-aiplatform.googleapis.com` under `/locations/asia-south1/` (or, in a test lane, the
 *   loopback stub the env schema allows); anything else is refused before a socket opens. A stray `GOOGLE_VERTEX_API_KEY` (express mode, the
 *   global endpoint) is therefore refused too, and the env schema rejects that name.
 * - Structured output through `generateText` + `Output.object` (the provider-native response schema; `generateObject` is deprecated in AI SDK
 *   7). One attempt (`maxRetries: 0`), aborted by the gateway at the reserved timeout.
 * - Errors leave as `AiProviderError(kind)` only: never the provider's message, status text or body.
 */

export const VERTEX_HOST = `${AI_VERTEX_LOCATION}-aiplatform.googleapis.com`;

/** Test seams (DI, never an env branch): a fetch to capture with and a bearer token in place of the service-account exchange. */
export interface VertexSeams {
  fetch?: typeof fetch;
  bearer?: () => Promise<string>;
}

function decodeCredentials(b64: string): { client_email: string; private_key: string; project_id?: string } {
  const json = JSON.parse(atob(b64.trim())) as Record<string, unknown>;
  if (typeof json.client_email !== "string" || typeof json.private_key !== "string") throw new AiProviderError("unavailable");
  return { client_email: json.client_email, private_key: json.private_key, project_id: typeof json.project_id === "string" ? json.project_id : undefined };
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL | null {
  try {
    return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  } catch {
    return null;
  }
}

export function createVertexProvider(config: AiRuntimeConfig, seams: VertexSeams = {}): AiProvider {
  const stub = config.stubBaseUrl ? new URL(config.stubBaseUrl) : null;
  const expectedHost = stub ? stub.host : VERTEX_HOST;
  const expectedProtocol = stub ? stub.protocol : "https:";
  const path = `/v1beta1/projects/${encodeURIComponent(config.project)}/locations/${AI_VERTEX_LOCATION}/publishers/google`;
  const baseFetch = seams.fetch ?? fetch;
  // The bearer: injected (tests), a fixed token for the loopback stub, or null = the service-account exchange inside the SDK.
  const bearer = seams.bearer ?? (stub ? async () => "stub-token" : null);

  const guardedFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = requestUrl(input);
    if (!url || url.host !== expectedHost || url.protocol !== expectedProtocol || !url.pathname.startsWith(path)) {
      log.error({ event: "ai.host_refused" });
      throw new AiProviderError("unavailable");
    }
    const headers = new Headers(init?.headers);
    if (bearer) {
      // Express mode is used only as the SDK's no-OAuth path; its key header never leaves this function.
      headers.delete("x-goog-api-key");
      headers.set("authorization", `Bearer ${await bearer()}`);
    }
    return baseFetch(url.href, { ...init, headers });
  }) as typeof fetch;

  const vertex = bearer
    ? createVertex({ apiKey: async () => "unused", baseURL: `${expectedProtocol}//${expectedHost}${path}`, fetch: guardedFetch })
    : (() => {
        const credentials = decodeCredentials(config.credentials ?? "");
        return createVertex({
          project: config.project,
          location: AI_VERTEX_LOCATION,
          baseURL: `https://${VERTEX_HOST}${path}`,
          googleAuthOptions: {
            credentials: { client_email: credentials.client_email, private_key: credentials.private_key },
            projectId: config.project,
          },
          fetch: guardedFetch,
        });
      })();

  return {
    provider: "vertex",
    model: config.modelId,
    region: AI_VERTEX_LOCATION,
    async generateStructured<T>(request: AiStructuredRequest<T>): Promise<AiStructuredResult> {
      if (request.input.kind !== "text") throw new AiProviderError("not_supported");
      try {
        const result = await generateText({
          model: vertex(config.modelId),
          system: request.system,
          prompt: request.input.text,
          output: Output.object({ schema: request.schema }),
          maxRetries: 0,
          temperature: 0,
          maxOutputTokens: request.maxOutputTokens,
          abortSignal: request.signal,
        });
        return {
          object: result.output as unknown,
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
        };
      } catch (err) {
        if (err instanceof AiProviderError) throw err;
        if (request.signal.aborted) throw new AiProviderError("timeout");
        const name = err instanceof Error ? err.name : "";
        // The SDK's output errors (no object, JSON parse, type validation): the model answered, but not in the schema.
        if (/NoObjectGenerated|NoOutputGenerated|JSONParse|TypeValidation|NoContentGenerated/i.test(name)) {
          throw new AiProviderError("invalid_output");
        }
        throw new AiProviderError("unavailable");
      }
    },
  };
}
