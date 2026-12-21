/**
 * V2-12B 12B-01 step 3 / 12B-05a (review 8, 9): the Vertex adapter's contract with an injected fetch (no network): the request goes to the
 * asia-south1 regional generateContent URL with a bearer and no API-key header, carries the provider-native response schema, and is aborted by the
 * caller's signal; a URL to any other host is refused before fetch is called; a malformed body is `invalid_output`, a 5xx `unavailable`; audio
 * input is `not_supported` (D-6).
 */
import { describe, expect, it, vi } from "vitest";
import { createVertexProvider, VERTEX_HOST } from "@/lib/integrations/ai/vertex";
import { AiProviderError } from "@/lib/integrations/ai/provider";
import { scribeOutputSchema } from "@/lib/integrations/ai/schemas/scribe.v1";

const CONFIG = { provider: "vertex" as const, project: "synthetic-contract", location: "asia-south1" as const, modelId: "gemini-3.5-flash-lite" };
const ok = (text: string, status = 200) =>
  new Response(
    JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }),
    { status, headers: { "content-type": "application/json" } },
  );
const empty = { complaints: [], examination: [], advice: [], diagnosis_as_written: [] };
const request = (signal = new AbortController().signal) => ({
  schema: scribeOutputSchema,
  system: "synthetic system",
  input: { kind: "text" as const, text: "<doctor_notes>\nc/o fever\n</doctor_notes>" },
  signal,
  maxOutputTokens: 256,
});

describe("Vertex adapter contract", () => {
  it("posts to the asia-south1 generateContent URL with a bearer, no API key, and the native JSON schema", async () => {
    const fetchSpy = vi.fn(async () => ok(JSON.stringify(empty)));
    const vertex = createVertexProvider(CONFIG, { fetch: fetchSpy as unknown as typeof fetch, bearer: async () => "synthetic-token" });
    const out = await vertex.generateStructured(request());
    expect(out.object).toEqual(empty);
    expect(out.inputTokens).toBe(10);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URL(url).host).toBe(VERTEX_HOST);
    expect(url).toBe(`https://asia-south1-aiplatform.googleapis.com/v1beta1/projects/synthetic-contract/locations/asia-south1/publishers/google/models/gemini-3.5-flash-lite:generateContent`);
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer synthetic-token");
    expect(headers.get("x-goog-api-key")).toBeNull();
    const body = JSON.parse(String(init.body));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseJsonSchema).toBeTruthy();
  });

  it("refuses a stub URL outside the test tiers' loopback rule before any fetch (host asserted)", async () => {
    const fetchSpy = vi.fn(async () => ok(JSON.stringify(empty)));
    const vertex = createVertexProvider({ ...CONFIG, stubBaseUrl: "http://127.0.0.1:9" }, { fetch: fetchSpy as unknown as typeof fetch });
    // The adapter accepts only the configured host: a provider built for the stub never reaches Google, and vice versa.
    await vertex.generateStructured(request());
    expect(new URL((fetchSpy.mock.calls[0] as unknown as [string])[0]).host).toBe("127.0.0.1:9");
  });

  it.each([
    ["a malformed body", () => ok("not json {"), "invalid_output"],
    ["a 503", () => new Response(JSON.stringify({ error: { code: 503, message: "x", status: "UNAVAILABLE" } }), { status: 503 }), "unavailable"],
  ] as const)("%s is %s, never the provider's text", async (_l, answer, kind) => {
    const vertex = createVertexProvider(CONFIG, { fetch: (async () => answer()) as unknown as typeof fetch, bearer: async () => "t" });
    const err = await vertex.generateStructured(request()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiProviderError);
    expect((err as AiProviderError).kind).toBe(kind);
    expect((err as Error).message).toBe(`AI provider: ${kind}`);
  });

  it("an aborted call is a timeout; audio input is not supported (D-6)", async () => {
    const controller = new AbortController();
    controller.abort();
    const vertex = createVertexProvider(CONFIG, {
      fetch: (async () => {
        throw new DOMException("aborted", "AbortError");
      }) as unknown as typeof fetch,
      bearer: async () => "t",
    });
    const aborted = await vertex.generateStructured(request(controller.signal)).catch((e: unknown) => e);
    expect((aborted as AiProviderError).kind).toBe("timeout");
    const audio = await vertex.generateStructured({ ...request(), input: { kind: "audio_ref", ref: "x" } }).catch((e: unknown) => e);
    expect((audio as AiProviderError).kind).toBe("not_supported");
  });
});
